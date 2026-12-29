/**
 * Host half of the `dsh-webfetch-proxy` bundle.
 *
 * Registers a `proxy-http` WebFetchProvider for the web seam. That provider is
 * the only place in this plugin that sends through the configured HTTP(S)
 * proxy; the process-wide undici dispatcher is never replaced, so unrelated
 * outbound requests (model routes, MCP, telemetry) stay direct.
 *
 * The provider reuses the same retrieval policy as the shipped `http`
 * provider (URL validation, same-origin redirects, byte/char caps, charset
 * decoding), but sends through an undici `ProxyAgent` built from the proxy
 * settings saved in this plugin's own Config. Its `ready()` honors the
 * `webFetchMode` setting: always available, prefer the token-backed search
 * (hidden while `ctx.web.searchReady()` is ready), or disabled.
 *
 * It also registers one authenticated `connection.fetch` route below `/api`
 * that the left-sidebar panel uses to read and save the proxy settings.
 */
import { ProxyAgent, fetch as undiciFetch } from 'undici'

class WebError extends Error {
  constructor(message, code, options) {
    super(message, options)
    this.name = 'WebError'
    this.code = code
  }
}

export const name = 'webfetch-proxy'
export const inject = ['web', 'connection']

const PROVIDER_ID = 'proxy-http'
const ROUTE_PATH = '/api/dsh-webfetch-proxy/config'
const WEB_FETCH_MODES = ['always', 'prefer-search', 'disabled']
const DEFAULT_NO_PROXY = [
  '127.0.0.1',
  'localhost',
  '::1',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '169.254.0.0/16',
  'fc00::/7',
  'fe80::/10',
]

const MAX_URL_LENGTH = 2048
const MAX_RESPONSE_BYTES = 5_000_000
const MAX_BODY_CHARS = 100_000
const MAX_REDIRECTS = 5
const FETCH_TIMEOUT_MS = 30_000
const USER_AGENT = 'deepseek-harness/0.0.1 (+https://github.com/deepseek-ai)'

/** Normalize one proxy settings object from the row's Config. */
function normalizeSettings(config) {
  const raw = config && typeof config === 'object' ? config : {}
  const enabled = raw.enabled === true
  const proxyUrl = typeof raw.proxyUrl === 'string' ? raw.proxyUrl.trim() : ''
  const source = Array.isArray(raw.noProxy) ? raw.noProxy : DEFAULT_NO_PROXY
  const noProxy = source
    .filter(entry => typeof entry === 'string' && entry.trim().length > 0)
    .map(entry => entry.trim())
  const webFetchMode = WEB_FETCH_MODES.includes(raw.webFetchMode) ? raw.webFetchMode : 'always'
  return { enabled, proxyUrl, noProxy, webFetchMode }
}

/** Validate a proxy URL for saving and for use. Throws a plain Error on misuse. */
function assertProxyUrl(value) {
  if (value.length === 0) throw new Error('请填写代理地址，例如 http://127.0.0.1:7890')
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    throw new Error(`代理地址不是有效的 URL：${value}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('代理地址只支持 http:// 或 https://')
  }
  if (parsed.hostname.length === 0) throw new Error('代理地址缺少主机名')
}

function normalizeHost(hostname) {
  return hostname.toLowerCase().replace(/^\[/, '').replace(/\]$/, '')
}

/** Parse an IPv4 literal into an unsigned 32-bit number, or undefined. */
function parseIpv4(hostname) {
  const parts = hostname.split('.')
  if (parts.length !== 4) return undefined
  let value = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined
    const octet = Number(part)
    if (octet > 255) return undefined
    value = (value << 8) | octet
  }
  return value >>> 0
}

/** Parse an IPv6 literal (with optional `::` and zone) into a 128-bit BigInt, or undefined. */
function parseIpv6(hostname) {
  const raw = hostname.split('%')[0]
  if (!raw.includes(':')) return undefined
  const halves = raw.split('::')
  if (halves.length > 2) return undefined
  const parseGroups = part => {
    if (part.length === 0) return []
    const groups = []
    const pieces = part.split(':')
    for (let index = 0; index < pieces.length; index += 1) {
      const piece = pieces[index]
      if (piece.includes('.')) {
        if (index !== pieces.length - 1) return undefined
        const v4 = parseIpv4(piece)
        if (v4 === undefined) return undefined
        groups.push((v4 >>> 16) & 0xffff, v4 & 0xffff)
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(piece)) return undefined
        groups.push(Number.parseInt(piece, 16))
      }
    }
    return groups
  }
  const head = parseGroups(halves[0])
  if (head === undefined) return undefined
  if (halves.length === 1) {
    if (head.length !== 8) return undefined
  } else {
    const tail = parseGroups(halves[1])
    if (tail === undefined) return undefined
    if (head.length + tail.length > 8) return undefined
    head.push(...new Array(8 - head.length - tail.length).fill(0), ...tail)
  }
  let value = 0n
  for (const group of head) value = (value << 16n) | BigInt(group)
  return value
}

/** Parse an IPv4 or IPv6 literal into `{ value, bits }`, or undefined. */
function parseIp(hostname) {
  const v4 = parseIpv4(hostname)
  if (v4 !== undefined) return { value: BigInt(v4), bits: 32 }
  const v6 = parseIpv6(hostname)
  if (v6 !== undefined) return { value: v6, bits: 128 }
  return undefined
}

/** Whether an IP host falls inside a `prefix/bits` entry of the same address family. */
function matchesCidr(host, entry) {
  const slash = entry.indexOf('/')
  if (slash === -1) return false
  const prefixText = entry.slice(slash + 1)
  if (!/^\d{1,3}$/.test(prefixText)) return false
  const prefix = Number(prefixText)
  const base = parseIp(entry.slice(0, slash))
  const address = parseIp(host)
  if (base === undefined || address === undefined) return false
  if (base.bits !== address.bits || prefix > base.bits) return false
  if (prefix === 0) return true
  const shift = BigInt(base.bits - prefix)
  return (address.value >> shift) === (base.value >> shift)
}

/** Loopback hosts (`localhost`, `*.localhost`, 127.0.0.0/8, ::1) always skip the proxy. */
function isLoopbackHost(host) {
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  const ip = parseIp(host)
  if (ip === undefined) return false
  if (ip.bits === 32) return (ip.value >> 24n) === 127n
  return ip.value === 1n
}

/** Whether the target host must skip the proxy (loopback always does). */
function bypassesProxy(noProxy, hostname) {
  const host = normalizeHost(hostname)
  if (isLoopbackHost(host)) return true
  for (const entry of noProxy) {
    const value = normalizeHost(entry)
    if (value.length === 0) continue
    if (value === '*') return true
    if (matchesCidr(host, value)) return true
    if (host === value) return true
    if (value.startsWith('.')) {
      if (host.endsWith(value)) return true
    } else if (host.endsWith(`.${value}`)) {
      return true
    }
  }
  return false
}

/**
 * Whether the web seam's selected search provider is ready for `llmProvider`'s
 * route, i.e. the token-backed `web_search` can run. Requires at least one
 * registered search provider because `searchReady()` answers true when
 * selection fails and the failure surfaces from `search()` instead.
 */
async function searchAvailableFor(web, llmProvider) {
  if (web === undefined || typeof web.searchReady !== 'function') return false
  if (typeof web.listProviders === 'function') {
    const providers = web.listProviders()
    if (!Array.isArray(providers?.search) || providers.search.length === 0) return false
  }
  try {
    return (await web.searchReady(llmProvider)) === true
  } catch {
    return false
  }
}

function parseFetchUrl(input) {
  let url
  try {
    url = new URL(input)
  } catch (error) {
    throw new WebError(`invalid URL: ${input}`, 'WEB_INVALID_URL', { cause: error })
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new WebError(`unsupported URL scheme "${url.protocol}" (only http and https are allowed)`, 'WEB_INVALID_URL')
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new WebError('credentials in URLs are not allowed', 'WEB_BLOCKED_URL')
  }
  return url
}

function validateFetchUrl(input) {
  if (input.length > MAX_URL_LENGTH) {
    throw new WebError(`URL exceeds the maximum length of ${MAX_URL_LENGTH}`, 'WEB_INVALID_URL')
  }
  return parseFetchUrl(input)
}

function isSameOrigin(a, b) {
  return a.protocol === b.protocol && a.hostname === b.hostname && a.port === b.port
}

function classifyContentType(contentType) {
  const mime = (contentType ?? '').replace(/;.*$/s, '').trim().toLowerCase()
  if (mime === 'text/html' || mime === 'application/xhtml+xml') return 'html'
  if (mime.startsWith('text/')) return 'text'
  if (mime === 'application/json' || mime === 'application/xml' || mime.endsWith('+json') || mime.endsWith('+xml')) return 'text'
  return undefined
}

function parseCharset(contentType) {
  const match = /;\s*charset\s*=\s*"?([^";]+)"?/i.exec(contentType ?? '')
  return match?.[1]?.trim().toLowerCase()
}

function isUtf8Label(label) {
  try {
    return new TextDecoder(label).encoding === 'utf-8'
  } catch {
    return false
  }
}

function decoderForCharset(charset) {
  const declared = charset ?? 'utf-8'
  try {
    return new TextDecoder(declared)
  } catch (error) {
    if (declared.split(/[\s,]+/).some(isUtf8Label)) return new TextDecoder('utf-8', { fatal: true })
    throw new WebError(`unsupported charset "${declared}"`, 'WEB_UNSUPPORTED_CONTENT_TYPE', { cause: error })
  }
}

function isRedirectStatus(status) {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308
}

/** The proxy-aware fetch provider. One instance per plugin activation. */
class ProxyHttpFetchProvider {
  id = PROVIDER_ID
  title = 'HTTP via proxy'
  description = {
    en: 'Fetches public HTTP(S) pages through your configured proxy, with the same local policy as the built-in fetcher.',
    zh: '通过你配置的代理抓取公开的 HTTP(S) 页面，其余抓取策略与内置抓取器一致。',
  }

  constructor(settings, searchAvailable) {
    this.settings = settings
    this.searchAvailable = searchAvailable
    this.agents = new Map()
  }

  available() {
    return true
  }

  /**
   * Whether `web_fetch` may be offered to a model on `llmProvider`'s route.
   * `tool-web` withholds the tool while this answers false.
   * - `disabled`: never ready.
   * - `prefer-search`: not ready while the token-backed search is ready for the
   *   route, so the model uses `web_search` first and falls back to `web_fetch`
   *   only when search is unavailable.
   * - `always`: always ready.
   */
  async ready(llmProvider) {
    if (this.settings.webFetchMode === 'disabled') return false
    if (this.settings.webFetchMode !== 'prefer-search') return true
    try {
      return !(await this.searchAvailable(llmProvider))
    } catch {
      return true
    }
  }

  /** Build (or reuse) the ProxyAgent for one proxy URL. */
  agentFor(proxyUrl) {
    let agent = this.agents.get(proxyUrl)
    if (agent === undefined) {
      agent = new ProxyAgent({ uri: proxyUrl })
      this.agents.set(proxyUrl, agent)
    }
    return agent
  }

  /** Choose the ProxyAgent for this URL, or undefined for a direct fetch. */
  dispatcherFor(url) {
    if (!this.settings.enabled) return undefined
    if (this.settings.proxyUrl.length === 0) {
      throw new WebError('代理已启用，但还没有填写代理地址', 'WEB_PROVIDER_ERROR')
    }
    if (bypassesProxy(this.settings.noProxy, url.hostname)) return undefined
    try {
      assertProxyUrl(this.settings.proxyUrl)
    } catch (error) {
      throw new WebError(error instanceof Error ? error.message : String(error), 'WEB_PROVIDER_ERROR', { cause: error })
    }
    return this.agentFor(this.settings.proxyUrl)
  }

  async fetch(request, signal) {
    if (this.settings.webFetchMode === 'disabled') {
      throw new WebError('web_fetch is disabled by the plugin settings', 'WEB_FETCH_DISABLED')
    }
    if (signal?.aborted) throw new WebError('web fetch aborted', 'WEB_ABORTED')
    const timeoutSignal = AbortSignal.timeout(FETCH_TIMEOUT_MS)
    const combined = signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal])
    try {
      return await this.run(request.url, combined)
    } catch (error) {
      if (error instanceof WebError) throw error
      if (timeoutSignal.aborted && !(signal?.aborted)) {
        throw new WebError('web fetch timed out', 'WEB_FETCH_TIMEOUT', { cause: error })
      }
      if (combined.aborted) throw new WebError('web fetch aborted', 'WEB_ABORTED', { cause: error })
      throw new WebError(`web fetch failed: ${error instanceof Error ? error.message : String(error)}`, 'WEB_PROVIDER_ERROR', { cause: error })
    }
  }

  async run(initialInput, signal) {
    let currentUrl = validateFetchUrl(initialInput)
    let redirectsFollowed = 0
    for (;;) {
      const response = await this.requestOnce(currentUrl, signal)
      if (isRedirectStatus(response.status)) {
        if (redirectsFollowed >= MAX_REDIRECTS) {
          await response.body?.cancel()
          throw new WebError(`exceeded the maximum of ${MAX_REDIRECTS} redirects`, 'WEB_REDIRECT_BLOCKED')
        }
        const location = response.headers.get('location')
        if (location === null) {
          await response.body?.cancel()
          throw new WebError(`redirect response (HTTP ${response.status}) without a Location header`, 'WEB_PROVIDER_ERROR')
        }
        let next
        try {
          next = validateFetchUrl(new URL(location, currentUrl).toString())
          if (!isSameOrigin(next, currentUrl)) {
            throw new WebError(
              `cross-origin redirect to ${next.origin} is not followed automatically; retry against that URL directly`,
              'WEB_REDIRECT_BLOCKED',
            )
          }
        } catch (error) {
          await response.body?.cancel()
          throw error
        }
        await response.body?.cancel()
        currentUrl = next
        redirectsFollowed += 1
        continue
      }
      return await this.readBody(response, currentUrl)
    }
  }

  async requestOnce(url, signal) {
    const headers = {
      'user-agent': USER_AGENT,
      'accept': 'text/html,application/xhtml+xml,text/*;q=0.9,application/json;q=0.8',
    }
    const dispatcher = this.dispatcherFor(url)
    const init = { method: 'GET', redirect: 'manual', headers, signal }
    if (dispatcher !== undefined) init.dispatcher = dispatcher
    return await undiciFetch(url, init)
  }

  async readBody(response, finalUrl) {
    const contentType = response.headers.get('content-type')
    const kind = classifyContentType(contentType)
    if (kind === undefined) {
      await response.body?.cancel()
      throw new WebError(`unsupported content type "${contentType ?? 'unknown'}"`, 'WEB_UNSUPPORTED_CONTENT_TYPE')
    }
    let decoder
    try {
      decoder = decoderForCharset(parseCharset(contentType))
    } catch (error) {
      await response.body?.cancel()
      throw error
    }
    const declared = response.headers.get('content-length')
    if (declared !== null) {
      const length = Number(declared)
      if (Number.isFinite(length) && length > MAX_RESPONSE_BYTES) {
        await response.body?.cancel()
        throw new WebError(`response exceeds the maximum of ${MAX_RESPONSE_BYTES} bytes`, 'WEB_FETCH_TOO_LARGE')
      }
    }
    if (response.body === null) {
      return { url: finalUrl.toString(), statusCode: response.status, body: { kind: 'text', content: '' }, truncated: false }
    }
    const chunks = []
    let total = 0
    let truncatedByBytes = false
    const reader = response.body.getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        const remaining = MAX_RESPONSE_BYTES - total
        if (value.byteLength > remaining) {
          chunks.push(value.subarray(0, remaining))
          total += remaining
          truncatedByBytes = true
          break
        }
        chunks.push(value)
        total += value.byteLength
      }
    } finally {
      await reader.cancel().catch(() => {})
    }
    const bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    let decoded
    try {
      decoded = decoder.decode(bytes, { stream: decoder.fatal && truncatedByBytes })
    } catch (error) {
      throw new WebError(
        'response body is not valid UTF-8 for the malformed charset declaration',
        'WEB_UNSUPPORTED_CONTENT_TYPE',
        { cause: error },
      )
    }
    const truncatedByChars = decoded.length > MAX_BODY_CHARS
    const content = truncatedByChars ? decoded.slice(0, MAX_BODY_CHARS) : decoded
    return {
      url: finalUrl.toString(),
      statusCode: response.status,
      body: kind === 'html' ? { kind: 'html', content } : { kind: 'text', content },
      truncated: truncatedByBytes || truncatedByChars,
    }
  }

  /** Close every ProxyAgent this provider created. */
  async close() {
    const agents = [...this.agents.values()]
    this.agents.clear()
    await Promise.all(agents.map(agent => agent.close().catch(() => {})))
  }
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/** Register the proxy fetch provider and the config route on `ctx`. */
export function apply(ctx, config) {
  const settings = normalizeSettings(config)

  const provider = new ProxyHttpFetchProvider(settings, llmProvider => searchAvailableFor(ctx.web, llmProvider))
  ctx.effect(() => {
    const dispose = ctx.web.registerFetchProvider(provider)
    return () => {
      dispose()
      void provider.close()
    }
  })

  const route = {
    path: ROUTE_PATH,
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    async fetch(request) {
      try {
        if (request.method === 'GET') {
          return jsonResponse({ ...settings, provider: PROVIDER_ID })
        }
        // POST: validate and persist through the profile config editor so the
        // saved values live in the user's own patch layer.
        const body = await request.json()
        if (body !== null && typeof body === 'object' && body.webFetchMode !== undefined && !WEB_FETCH_MODES.includes(body.webFetchMode)) {
          return jsonResponse({ ok: false, error: '无效的 web_fetch 模式' }, 400)
        }
        const next = normalizeSettings(body)
        if (next.enabled && next.proxyUrl.length === 0) {
          return jsonResponse({ ok: false, error: '启用代理前需要先填写代理地址' }, 400)
        }
        if (next.proxyUrl.length > 0) {
          try {
            assertProxyUrl(next.proxyUrl)
          } catch (error) {
            return jsonResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }, 400)
          }
        }
        const editor = ctx.get('configEditor')
        const entry = ctx.fiber?.entry
        if (editor === undefined || entry === undefined) {
          return jsonResponse({ ok: false, error: '当前 profile 不支持保存插件配置' }, 500)
        }
        await editor.edit(entry, current => ({ ...current, ...next }))
        return jsonResponse({ ok: true, config: next })
      } catch (error) {
        return jsonResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }, 400)
      }
    },
  }
  ctx.effect(() => ctx.connection.fetch.register(route))
}
