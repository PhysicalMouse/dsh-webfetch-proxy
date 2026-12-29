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
 * When a search endpoint URL and key are configured, it also registers
 * `mcp-web-search`, a `WebSearchProvider` that speaks MCP Streamable HTTP
 * against that endpoint.
 *
 * It also registers one authenticated `connection.fetch` route below `/api`
 * that the left-sidebar panel uses to read and save the settings.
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
const SEARCH_PROVIDER_ID = 'mcp-web-search'
const MCP_PROTOCOL_VERSION = '2025-06-18'
const MCP_CLIENT_INFO = { name: 'dsh-webfetch-proxy', version: '1.0.0' }
const SEARCH_TIMEOUT_MS = 30_000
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
  const searchUrl = typeof raw.searchUrl === 'string' ? raw.searchUrl.trim() : ''
  const searchApiKey = typeof raw.searchApiKey === 'string' ? raw.searchApiKey.trim() : ''
  return { enabled, proxyUrl, noProxy, webFetchMode, searchUrl, searchApiKey }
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

/** Validate the MCP search endpoint URL. Throws a plain Error on misuse. */
function assertSearchUrl(value) {
  if (value.length === 0) throw new Error('请填写搜索服务地址，例如 http://127.0.0.1:8080/mcp/web-search')
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    throw new Error(`搜索服务地址不是有效的 URL：${value}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('搜索服务地址只支持 http:// 或 https://')
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new Error('搜索服务地址里不要内嵌账号密码，请使用密钥字段')
  }
  if (parsed.hostname.length === 0) throw new Error('搜索服务地址缺少主机名')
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

/** First non-empty trimmed string among the arguments. */
function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
}

/** Whether a parsed search payload entry carries a candidate URL field. */
function looksLikeSource(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  return firstString(value.url, value.link, value.href, value.sourceUrl, value.source_url) !== undefined
}

/** Find the first array of source-like entries inside a parsed MCP payload. */
function findResultArray(value, depth = 0) {
  if (depth > 4 || value === null || typeof value !== 'object') return undefined
  if (Array.isArray(value)) return value.some(item => looksLikeSource(item)) ? value : undefined
  const preferredKeys = ['results', 'sources', 'items', 'data', 'hits', 'pages', 'organic', 'webpages', 'links']
  for (const key of preferredKeys) {
    if (Object.prototype.hasOwnProperty.call(value, key)) {
      const nested = findResultArray(value[key], depth + 1)
      if (nested !== undefined) return nested
    }
  }
  for (const nestedValue of Object.values(value)) {
    if (nestedValue !== null && typeof nestedValue === 'object') {
      const nested = findResultArray(nestedValue, depth + 1)
      if (nested !== undefined) return nested
    }
  }
  return undefined
}

/** Map a parsed JSON object/array into an optional answer plus candidate entries. */
function searchPayloadFromJson(value) {
  if (value === null || typeof value !== 'object') return undefined
  if (Array.isArray(value)) return { content: undefined, candidates: value }
  const content = firstString(value.answer, value.summary, typeof value.content === 'string' ? value.content : undefined)
  const array = findResultArray(value)
  if (array !== undefined) return { content, candidates: array }
  if (looksLikeSource(value)) return { content, candidates: [value] }
  return { content, candidates: [] }
}

/** Extract markdown/plain links from a text search result as a last resort. */
function parseSourcesFromText(text) {
  const sources = []
  const seen = new Set()
  const linkPattern = /\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.length === 0) continue
    linkPattern.lastIndex = 0
    let matched = false
    let match
    while ((match = linkPattern.exec(line)) !== null) {
      const url = match[2]
      matched = true
      if (seen.has(url)) continue
      seen.add(url)
      const title = match[1].trim()
      const snippet = line.replace(match[0], '').replace(/^[\s\-*•\d.、]+/, '').trim()
      sources.push({ url, ...(title.length > 0 ? { title } : {}), ...(snippet.length > 0 ? { snippet } : {}) })
    }
    if (!matched) {
      const plain = line.match(/https?:\/\/[^\s<>()]+/)
      if (plain !== null && !seen.has(plain[0])) {
        seen.add(plain[0])
        sources.push({ url: plain[0] })
      }
    }
  }
  return sources
}

/** Convert one candidate entry from the MCP tool into a WebSearchSource. */
function sourceFromCandidate(candidate) {
  if (typeof candidate === 'string') {
    const url = candidate.trim()
    return /^https?:\/\//i.test(url) ? { url } : undefined
  }
  if (candidate === null || typeof candidate !== 'object') return undefined
  const urlText = firstString(candidate.url, candidate.link, candidate.href, candidate.sourceUrl, candidate.source_url)
  if (urlText === undefined) return undefined
  let parsed
  try {
    parsed = new URL(urlText)
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
  const source = { url: parsed.toString() }
  const title = firstString(candidate.title, candidate.name, candidate.headline)
  if (title !== undefined) source.title = title
  const snippet = firstString(candidate.snippet, candidate.excerpt, candidate.description)
  if (snippet !== undefined) source.snippet = snippet
  const summary = firstString(candidate.summary, candidate.content, candidate.text, snippet)
  if (summary !== undefined) source.summary = summary
  const publishedAt = firstString(candidate.publishedAt, candidate.published_at, candidate.publishedDate, candidate.published_date, candidate.date, candidate.timestamp)
  if (publishedAt !== undefined) source.publishedAt = publishedAt
  return source
}

function collectTextParts(result) {
  if (!Array.isArray(result?.content)) return []
  const texts = []
  for (const part of result.content) {
    if (part !== null && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
      texts.push(part.text)
    }
  }
  return texts
}

/** Normalize an MCP tools/call result into the seam's WebSearchResult shape. */
function normalizeSearchResult(toolResult) {
  if (toolResult === null || typeof toolResult !== 'object') {
    throw new WebError('MCP search tool returned no result', 'WEB_PROVIDER_ERROR')
  }
  const texts = collectTextParts(toolResult)
  if (toolResult.isError === true) {
    const message = texts.join('\n').trim() || 'MCP search tool returned an error'
    throw new WebError(`web search failed: ${message}`, 'WEB_PROVIDER_ERROR')
  }
  const sources = []
  const seen = new Set()
  let answer
  const addCandidates = (candidates, content) => {
    if (answer === undefined && content !== undefined) answer = content
    for (const candidate of candidates) {
      const source = sourceFromCandidate(candidate)
      if (source === undefined || seen.has(source.url)) continue
      seen.add(source.url)
      sources.push(source)
    }
  }
  if (toolResult.structuredContent !== undefined) {
    const parsed = searchPayloadFromJson(toolResult.structuredContent)
    if (parsed !== undefined) addCandidates(parsed.candidates, parsed.content)
  }
  for (const text of texts) {
    let parsedJson
    try {
      parsedJson = JSON.parse(text)
    } catch {
      parsedJson = undefined
    }
    if (parsedJson !== undefined) {
      const parsed = searchPayloadFromJson(parsedJson)
      if (parsed !== undefined) addCandidates(parsed.candidates, parsed.content)
      continue
    }
    addCandidates(parseSourcesFromText(text), undefined)
  }
  if (sources.length === 0) {
    const text = texts.join('\n').trim()
    if (text.length > 0) return { content: text.slice(0, 8000), sources: [], truncated: false }
    return { sources: [], truncated: false }
  }
  return { ...(answer !== undefined ? { content: answer } : {}), sources, truncated: false }
}

function parseErrorMessage(text) {
  try {
    const parsed = JSON.parse(text)
    const message = parsed?.error?.message ?? parsed?.message
    if (typeof message === 'string' && message.length > 0) return message
  } catch {
    // Not JSON; fall through to the plain-text excerpt.
  }
  return text.replace(/\s+/g, ' ').trim().slice(0, 300)
}

function mcpHttpError(status, text) {
  const detail = parseErrorMessage(text)
  const error = new WebError(
    `MCP search endpoint returned HTTP ${status}${detail.length > 0 ? `: ${detail}` : ''}`,
    'WEB_PROVIDER_ERROR',
  )
  if (status === 401 || status === 403) error.credentialRejected = true
  if (status === 404 || (status === 400 && /session/i.test(detail))) error.sessionExpired = true
  return error
}

function jsonRpcError(error) {
  const code = error?.code
  const message = typeof error?.message === 'string' ? error.message : 'unknown error'
  const wrapped = new WebError(`MCP error${code === undefined ? '' : ` ${code}`}: ${message}`, 'WEB_PROVIDER_ERROR')
  if (/session/i.test(message)) wrapped.sessionExpired = true
  return wrapped
}

function unwrapJsonRpcResponse(payload, expectedId) {
  const candidates = Array.isArray(payload) ? payload : [payload]
  const message = candidates.find(item => item !== null && typeof item === 'object'
    && (item.id === expectedId || (item.id !== undefined && String(item.id) === String(expectedId)))
    && ('result' in item || 'error' in item))
    ?? candidates.find(item => item !== null && typeof item === 'object' && ('result' in item || 'error' in item))
  if (message === undefined) throw new WebError('MCP search endpoint returned no JSON-RPC response', 'WEB_PROVIDER_ERROR')
  if (message.error !== undefined && message.error !== null) throw jsonRpcError(message.error)
  return message.result
}

function abortError() {
  const error = new Error('operation aborted')
  error.name = 'AbortError'
  return error
}

function raceAbort(promise, signal) {
  if (signal === undefined) return promise
  if (signal.aborted) return Promise.reject(abortError())
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError())
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value) },
      error => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
  })
}

function matchSseData(data, expectedId) {
  let parsed
  try {
    parsed = JSON.parse(data)
  } catch {
    return undefined
  }
  const messages = Array.isArray(parsed) ? parsed : [parsed]
  for (const message of messages) {
    if (message === null || typeof message !== 'object') continue
    if (!('result' in message || 'error' in message)) continue
    if (message.id === expectedId || (message.id !== undefined && String(message.id) === String(expectedId))) {
      return message
    }
  }
  return undefined
}

/** Read a Streamable HTTP SSE response until the JSON-RPC message for `expectedId` arrives. */
async function readSseJsonRpc(response, expectedId) {
  if (response.body === null) throw new WebError('MCP search endpoint returned an empty event stream', 'WEB_PROVIDER_ERROR')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let dataLines = []
  const dispatch = () => {
    if (dataLines.length === 0) return undefined
    const data = dataLines.join('\n')
    dataLines = []
    return matchSseData(data, expectedId)
  }
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let newlineIndex
      while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
        let line = buffer.slice(0, newlineIndex)
        buffer = buffer.slice(newlineIndex + 1)
        if (line.endsWith('\r')) line = line.slice(0, -1)
        if (line === '') {
          const message = dispatch()
          if (message !== undefined) return message
          continue
        }
        if (line.startsWith(':') || !line.startsWith('data:')) continue
        let data = line.slice(5)
        if (data.startsWith(' ')) data = data.slice(1)
        dataLines.push(data)
      }
    }
    buffer += decoder.decode()
    if (buffer.startsWith('data:')) {
      let data = buffer.slice(5)
      if (data.startsWith(' ')) data = data.slice(1)
      dataLines.push(data)
    }
    const message = dispatch()
    if (message !== undefined) return message
  } finally {
    await reader.cancel().catch(() => {})
  }
  throw new WebError('MCP search endpoint closed the stream without a response', 'WEB_PROVIDER_ERROR')
}

function toolNameFromEndpoint(endpoint) {
  try {
    const url = new URL(endpoint)
    const segments = url.pathname.split('/').filter(segment => segment.length > 0)
    const last = segments.at(-1)
    return last === undefined ? 'web-search' : decodeURIComponent(last)
  } catch {
    return 'web-search'
  }
}

function scoreToolName(name, fallback) {
  const normalized = name.toLowerCase()
  let score = 0
  if (normalized === fallback.toLowerCase()) score += 2
  if (normalized === 'web-search' || normalized === 'web_search' || normalized === 'websearch') score += 4
  else if (normalized.includes('web') && normalized.includes('search')) score += 3
  else if (normalized.includes('search')) score += 2
  return score
}

function chooseSearchTool(tools, fallbackName) {
  const usable = tools.filter(tool => tool !== null && typeof tool === 'object' && typeof tool.name === 'string')
  if (usable.length === 0) return undefined
  let best
  let bestScore = 0
  for (const tool of usable) {
    const score = scoreToolName(tool.name, fallbackName)
    if (score > bestScore) {
      best = tool
      bestScore = score
    }
  }
  if (best !== undefined) return best
  return usable.length === 1 ? usable[0] : undefined
}

function describeTool(tool) {
  const schema = tool?.inputSchema !== null && typeof tool?.inputSchema === 'object' ? tool.inputSchema : {}
  const properties = schema.properties !== null && typeof schema.properties === 'object' ? schema.properties : {}
  const names = Object.keys(properties)
  const queryField = ['query', 'q', 'search_query', 'searchQuery', 'keyword', 'keywords', 'text', 'prompt'].find(field => names.includes(field))
    ?? (names.length === 1 ? names[0] : 'query')
  const limitField = ['max_results', 'maxResults', 'limit', 'count', 'num_results', 'numResults', 'top_k', 'topK'].find(field => names.includes(field))
  const required = Array.isArray(schema.required) ? schema.required.filter(item => typeof item === 'string') : []
  return { name: tool.name, queryField, limitField, required }
}

function buildToolArguments(tool, request) {
  const args = { [tool.queryField]: request.query }
  if (tool.limitField !== undefined) {
    if (typeof request.maxResults === 'number' && Number.isFinite(request.maxResults)) args[tool.limitField] = request.maxResults
    else if (tool.required.includes(tool.limitField)) args[tool.limitField] = 10
  }
  return args
}

function translateMcpFailure(error, timeoutSignal) {
  if (error instanceof WebError) return error
  if (timeoutSignal?.aborted) {
    return new WebError('web search timed out while initializing the MCP endpoint', 'WEB_PROVIDER_ERROR', { cause: error })
  }
  return new WebError(
    `MCP search endpoint failed: ${error instanceof Error ? error.message : String(error)}`,
    'WEB_PROVIDER_ERROR',
    { cause: error },
  )
}

/** Minimal MCP Streamable HTTP (JSON-RPC over POST, JSON or SSE responses) client. */
class McpGatewayClient {
  constructor(endpoint, apiKey) {
    this.endpoint = endpoint
    this.apiKey = apiKey
    this.nextId = 1
    this.session = undefined
    this.sessionPromise = undefined
  }

  headersFor(session) {
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    }
    if (this.apiKey.length > 0) headers.authorization = `Bearer ${this.apiKey}`
    if (session?.id !== undefined) headers['mcp-session-id'] = session.id
    if (session?.protocolVersion !== undefined) headers['mcp-protocol-version'] = session.protocolVersion
    return headers
  }

  async post(message, signal, options = {}) {
    const session = options.session ?? this.session
    const response = await fetch(this.endpoint, {
      method: 'POST',
      headers: this.headersFor(session),
      body: JSON.stringify(message),
      redirect: 'error',
      signal,
    })
    const returnedSessionId = response.headers.get('mcp-session-id') ?? undefined
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      throw mcpHttpError(response.status, text)
    }
    if (options.responseExpected === false) {
      await response.body?.cancel().catch(() => {})
      return { result: undefined, sessionId: returnedSessionId }
    }
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
    let payload
    if (contentType.includes('text/event-stream')) {
      payload = await readSseJsonRpc(response, message.id)
    } else {
      const text = await response.text()
      if (text.trim().length === 0) throw new WebError('MCP search endpoint returned an empty response', 'WEB_PROVIDER_ERROR')
      try {
        payload = JSON.parse(text)
      } catch {
        throw new WebError('MCP search endpoint returned invalid JSON', 'WEB_PROVIDER_ERROR')
      }
    }
    return { result: unwrapJsonRpcResponse(payload, message.id), sessionId: returnedSessionId }
  }

  async initializeSession(signal) {
    const { result, sessionId } = await this.post({
      jsonrpc: '2.0',
      id: this.nextId++,
      method: 'initialize',
      params: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: MCP_CLIENT_INFO,
      },
    }, signal)
    if (result === null || typeof result !== 'object') {
      throw new WebError('MCP initialize returned no result', 'WEB_PROVIDER_ERROR')
    }
    const protocolVersion = typeof result.protocolVersion === 'string' && result.protocolVersion.length > 0
      ? result.protocolVersion
      : MCP_PROTOCOL_VERSION
    const session = { id: sessionId, protocolVersion, tool: undefined }
    await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' }, signal, { responseExpected: false, session })
    session.tool = await this.discoverTool(session, signal)
    return session
  }

  async discoverTool(session, signal) {
    const fallbackName = toolNameFromEndpoint(this.endpoint)
    let tools = []
    try {
      const { result } = await this.post({ jsonrpc: '2.0', id: this.nextId++, method: 'tools/list', params: {} }, signal, { session })
      if (Array.isArray(result?.tools)) tools = result.tools
    } catch (error) {
      if (error instanceof WebError && (error.sessionExpired || error.credentialRejected)) throw error
      tools = []
    }
    const chosen = chooseSearchTool(tools, fallbackName)
    if (chosen !== undefined) return describeTool(chosen)
    return { name: fallbackName, queryField: 'query', limitField: undefined, required: [] }
  }

  resetSession() {
    this.session = undefined
    this.sessionPromise = undefined
  }

  async ensureSession(signal) {
    if (this.session !== undefined) return this.session
    if (this.sessionPromise === undefined) {
      const timeoutSignal = AbortSignal.timeout(SEARCH_TIMEOUT_MS)
      this.sessionPromise = this.initializeSession(timeoutSignal).then(session => {
        this.session = session
        return session
      }).catch(error => {
        this.sessionPromise = undefined
        throw translateMcpFailure(error, timeoutSignal)
      })
    }
    return await raceAbort(this.sessionPromise, signal)
  }

  async callTool(request, signal) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const session = await this.ensureSession(signal)
      const args = buildToolArguments(session.tool, request)
      try {
        const { result } = await this.post({
          jsonrpc: '2.0',
          id: this.nextId++,
          method: 'tools/call',
          params: { name: session.tool.name, arguments: args },
        }, signal, { session })
        return result
      } catch (error) {
        if (attempt === 0 && error instanceof WebError && error.sessionExpired === true) {
          this.resetSession()
          continue
        }
        throw error
      }
    }
    throw new WebError('MCP search session could not be established', 'WEB_PROVIDER_ERROR')
  }
}

/** Search provider backed by a user-configured MCP Streamable HTTP endpoint. */
class McpWebSearchProvider {
  id = SEARCH_PROVIDER_ID
  title = 'MCP Web Search'
  description = {
    en: 'Searches the web through the configured MCP Streamable HTTP endpoint. Set its URL and key in the Web fetch proxy panel.',
    zh: '通过配置的 MCP Streamable HTTP 端点搜索网页；请在「网页抓取代理」面板中填写地址和密钥。',
  }

  constructor(settings) {
    this.settings = settings
    this.client = undefined
  }

  available() {
    try {
      assertSearchUrl(this.settings.searchUrl)
      return true
    } catch {
      return false
    }
  }

  async ready() {
    return this.available() && this.settings.searchApiKey.length > 0
  }

  clientFor() {
    if (this.client === undefined) this.client = new McpGatewayClient(this.settings.searchUrl, this.settings.searchApiKey)
    return this.client
  }

  async search(request, signal) {
    if (!this.available()) throw new WebError('MCP search endpoint is not configured', 'WEB_PROVIDER_ERROR')
    if (this.settings.searchApiKey.length === 0) throw new WebError('MCP search API key is not configured', 'WEB_PROVIDER_CREDENTIAL_MISSING')
    if (signal?.aborted) throw new WebError('web search aborted', 'WEB_ABORTED')
    const timeoutSignal = AbortSignal.timeout(SEARCH_TIMEOUT_MS)
    const combined = signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal])
    try {
      const toolResult = await this.clientFor().callTool(request, combined)
      return normalizeSearchResult(toolResult)
    } catch (error) {
      if (error instanceof WebError) throw error
      if (timeoutSignal.aborted && !(signal?.aborted)) {
        throw new WebError('web search timed out', 'WEB_PROVIDER_ERROR', { cause: error })
      }
      if (combined.aborted) throw new WebError('web search aborted', 'WEB_ABORTED', { cause: error })
      throw new WebError(`web search failed: ${error instanceof Error ? error.message : String(error)}`, 'WEB_PROVIDER_ERROR', { cause: error })
    }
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

  if (settings.searchUrl.length > 0 && settings.searchApiKey.length > 0) {
    const searchProvider = new McpWebSearchProvider(settings)
    ctx.effect(() => ctx.web.registerSearchProvider(searchProvider))
  }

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
        if (next.searchUrl.length > 0) {
          try {
            assertSearchUrl(next.searchUrl)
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
