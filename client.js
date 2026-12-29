/**
 * Client half of `dsh-webfetch-proxy`.
 *
 * Adds a left-sidebar entry and a main panel where the user sets the HTTP(S)
 * proxy that the Host's `web_fetch` tool uses. The panel reads and saves the
 * settings through the bundle's authenticated `connection.fetch` route.
 */
window.__ModuleLoader__.load({
  id: 'dsh-webfetch-proxy',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'webfetch.proxy'
    const PANEL_ID = 'webfetch-proxy'
    // Document-relative, exactly like the page's RPC calls (`api/...`).
    const ROUTE = 'api/dsh-webfetch-proxy/config'
    const WEB_FETCH_MODES = ['always', 'prefer-search', 'disabled']

    const zh = {
      title: '网页抓取代理',
      description:
        '配置 web_fetch 使用的 HTTP(S) 代理。只有网页抓取经过这个代理；模型请求等其他出站连接保持直连。',
      enabled: '启用代理',
      enabledHint: '开启后，web_fetch 抓取公网网页面会经过下面的代理；关闭则直连。',
      proxyUrl: '代理地址',
      proxyUrlPlaceholder: '例如 http://127.0.0.1:7890',
      noProxy: '不走代理的地址',
      noProxyHint: '用逗号分隔，支持域名、IP 和 CIDR 网段。回环地址始终直连。',
      webFetchMode: 'web_fetch 模式',
      webFetchModeHint:
        '「优先使用 Token 搜索」在 Token 搜索可用时隐藏 web_fetch，让模型先用 web_search，搜索不可用时自动回退到 web_fetch；「禁用 web_fetch」始终隐藏并向调用方报错。',
      webFetchModeAlways: '始终可用（走代理或直连）',
      webFetchModePreferSearch: '优先使用 Token 搜索',
      webFetchModeDisabled: '禁用 web_fetch',
      searchSection: 'MCP 搜索服务（可选）',
      searchUrl: '搜索服务地址（MCP）',
      searchUrlPlaceholder: 'http://127.0.0.1:8080/mcp/web-search',
      searchUrlHint:
        '标准 MCP Streamable HTTP 端点。填写地址和密钥并保存后，会注册名为 MCP Web Search 的搜索提供方，可在 DSH 的 Web 搜索设置里选择它。',
      searchApiKey: '搜索服务密钥',
      searchApiKeyPlaceholder: 'Bearer 密钥',
      searchApiKeyHint: '以 Authorization: Bearer 发送；只保存在本机 profile 配置里，不会写入仓库。',
      save: '保存',
      saving: '保存中…',
      retry: '重试',
      saved: '已保存，下一次 web_fetch 会使用新设置。',
      loading: '正在读取当前设置…',
      loadFailed: '读取设置失败：',
      saveFailed: '保存失败：',
      emptyProxy: '启用代理前需要先填写代理地址',
    }
    const en = {
      title: 'Web fetch proxy',
      description:
        'Set the HTTP(S) proxy that web_fetch uses. Only page fetches go through it; model requests and other outbound connections stay direct.',
      enabled: 'Enable proxy',
      enabledHint: 'When on, web_fetch sends external page requests through the proxy below; when off, it connects directly.',
      proxyUrl: 'Proxy URL',
      proxyUrlPlaceholder: 'e.g. http://127.0.0.1:7890',
      noProxy: 'Bypass list',
      noProxyHint: 'Comma separated. Accepts hostnames, IPs and CIDR ranges. Loopback always stays direct.',
      webFetchMode: 'web_fetch mode',
      webFetchModeHint:
        '"Prefer token search" hides web_fetch while the token-backed search is ready, so the model uses web_search first and falls back to web_fetch when search is unavailable. "Disable web_fetch" always hides it and rejects direct calls.',
      webFetchModeAlways: 'Always available (proxy or direct)',
      webFetchModePreferSearch: 'Prefer token search',
      webFetchModeDisabled: 'Disable web_fetch',
      searchSection: 'MCP search service (optional)',
      searchUrl: 'Search endpoint (MCP)',
      searchUrlPlaceholder: 'http://127.0.0.1:8080/mcp/web-search',
      searchUrlHint:
        'A standard MCP Streamable HTTP endpoint. Once the URL and key are saved, a search provider named MCP Web Search is registered; pick it in DSH web search settings.',
      searchApiKey: 'Search API key',
      searchApiKeyPlaceholder: 'Bearer key',
      searchApiKeyHint: 'Sent as Authorization: Bearer. Stored only in the local profile config, never committed to the repo.',
      save: 'Save',
      saving: 'Saving…',
      retry: 'Retry',
      saved: 'Saved. The next web_fetch call uses the new settings.',
      loading: 'Loading current settings…',
      loadFailed: 'Could not load settings: ',
      saveFailed: 'Could not save: ',
      emptyProxy: 'Enter a proxy URL before enabling the proxy.',
    }

    /** Read the current settings from the Host route. */
    async function readSettings() {
      const response = await fetch(ROUTE, { method: 'GET', cache: 'no-store' })
      const data = await response.json().catch(() => null)
      if (!response.ok || data === null) {
        throw new Error((data && data.error) || `HTTP ${response.status}`)
      }
      return data
    }

    /** Save the settings through the Host route. */
    async function writeSettings(input) {
      const response = await fetch(ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
        cache: 'no-store',
      })
      const data = await response.json().catch(() => null)
      if (!response.ok || data === null || data.ok === false) {
        throw new Error((data && data.error) || `HTTP ${response.status}`)
      }
      return data
    }

    const page = { height: '100%', overflowY: 'auto', padding: '32px', color: 'var(--dsw-alias-label-primary)', fontFamily: 'inherit' }
    const wrap = { maxWidth: 640, margin: '0 auto' }
    const heading = { fontSize: 22, fontWeight: 600, margin: '0 0 8px' }
    const paragraph = { color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.6, margin: '0 0 24px' }
    const card = { border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 12, padding: '20px', background: 'var(--dsw-alias-bg-layer-1)' }
    const row = { display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6 }
    const field = { marginTop: 18 }
    const label = { display: 'block', fontWeight: 500, marginBottom: 6, fontSize: 14 }
    const input = {
      width: '100%',
      boxSizing: 'border-box',
      padding: '8px 10px',
      borderRadius: 8,
      border: '1px solid var(--dsw-alias-border-l2)',
      background: 'var(--dsw-alias-bg-base)',
      color: 'var(--dsw-alias-label-primary)',
      fontSize: 14,
    }
    const hint = { color: 'var(--dsw-alias-label-tertiary)', fontSize: 12, marginTop: 6, lineHeight: 1.5 }
    const actions = { display: 'flex', alignItems: 'center', gap: 12, marginTop: 22 }
    const button = disabled => ({
      padding: '8px 16px',
      borderRadius: 8,
      border: 'none',
      background: 'var(--dsw-alias-button-primary-fill)',
      color: 'var(--dsw-alias-label-primary-foreground)',
      fontSize: 14,
      cursor: disabled ? 'default' : 'pointer',
      opacity: disabled ? 0.6 : 1,
    })
    const secondaryButton = {
      padding: '8px 12px',
      borderRadius: 8,
      border: '1px solid var(--dsw-alias-border-l2)',
      background: 'transparent',
      color: 'var(--dsw-alias-label-primary)',
      fontSize: 14,
      cursor: 'pointer',
    }
    const notice = ok => ({
      marginTop: 16,
      fontSize: 13,
      lineHeight: 1.5,
      color: ok ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-state-error-primary)',
    })

    function ProxyIcon(props) {
      const size = typeof props.size === 'number' ? props.size : 16
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
        },
        h('circle', { cx: 12, cy: 12, r: 9 }),
        h('path', { d: 'M3 12h18' }),
        h('path', { d: 'M12 3c2.4 2.6 3.7 5.6 3.7 9s-1.3 6.4-3.7 9c-2.4-2.6-3.7-5.6-3.7-9S9.6 5.6 12 3z' }),
      )
    }

    function ProxyPanel(props) {
      const t = props.t
      const [loading, setLoading] = React.useState(true)
      const [enabled, setEnabled] = React.useState(false)
      const [proxyUrl, setProxyUrl] = React.useState('')
      const [noProxy, setNoProxy] = React.useState('')
      const [webFetchMode, setWebFetchMode] = React.useState('always')
      const [searchUrl, setSearchUrl] = React.useState('')
      const [searchApiKey, setSearchApiKey] = React.useState('')
      const [saving, setSaving] = React.useState(false)
      const [error, setError] = React.useState(null)
      const [saved, setSaved] = React.useState(false)

      const load = React.useCallback(() => {
        setLoading(true)
        setError(null)
        readSettings()
          .then(data => {
            setEnabled(data.enabled === true)
            setProxyUrl(typeof data.proxyUrl === 'string' ? data.proxyUrl : '')
            setNoProxy(Array.isArray(data.noProxy) ? data.noProxy.join(', ') : '')
            setWebFetchMode(WEB_FETCH_MODES.includes(data.webFetchMode) ? data.webFetchMode : 'always')
            setSearchUrl(typeof data.searchUrl === 'string' ? data.searchUrl : '')
            setSearchApiKey(typeof data.searchApiKey === 'string' ? data.searchApiKey : '')
            setLoading(false)
          })
          .catch(err => {
            setError(t('loadFailed') + (err && err.message ? err.message : String(err)))
            setLoading(false)
          })
      }, [t])

      React.useEffect(() => {
        load()
      }, [load])

      const save = () => {
        setSaved(false)
        setError(null)
        const trimmed = proxyUrl.trim()
        if (enabled && trimmed.length === 0) {
          setError(t('emptyProxy'))
          return
        }
        setSaving(true)
        const payload = {
          enabled,
          proxyUrl: trimmed,
          webFetchMode: WEB_FETCH_MODES.includes(webFetchMode) ? webFetchMode : 'always',
          searchUrl: searchUrl.trim(),
          searchApiKey: searchApiKey.trim(),
          noProxy: noProxy
            .split(',')
            .map(part => part.trim())
            .filter(part => part.length > 0),
        }
        writeSettings(payload)
          .then(() => {
            setSaving(false)
            setSaved(true)
          })
          .catch(err => {
            setSaving(false)
            setError(t('saveFailed') + (err && err.message ? err.message : String(err)))
          })
      }

      if (loading) {
        return h('div', { style: page }, h('div', { style: wrap }, h('h1', { style: heading }, t('title')), h('p', { style: paragraph }, t('loading'))))
      }

      return h(
        'div',
        { style: page },
        h(
          'div',
          { style: wrap },
          h('h1', { style: heading }, t('title')),
          h('p', { style: paragraph }, t('description')),
          h(
            'div',
            { style: card },
            h(
              'div',
              { style: { marginBottom: 18 } },
              h('label', { htmlFor: 'webfetch-proxy-mode', style: label }, t('webFetchMode')),
              h(
                'select',
                {
                  id: 'webfetch-proxy-mode',
                  value: webFetchMode,
                  onChange: event => {
                    setWebFetchMode(event.target.value)
                    setSaved(false)
                  },
                  style: input,
                },
                h('option', { value: 'always' }, t('webFetchModeAlways')),
                h('option', { value: 'prefer-search' }, t('webFetchModePreferSearch')),
                h('option', { value: 'disabled' }, t('webFetchModeDisabled')),
              ),
              h('p', { style: hint }, t('webFetchModeHint')),
            ),
            h(
              'div',
              { style: row },
              h('input', {
                id: 'webfetch-proxy-enabled',
                type: 'checkbox',
                checked: enabled,
                onChange: event => {
                  setEnabled(event.target.checked)
                  setSaved(false)
                },
              }),
              h('label', { htmlFor: 'webfetch-proxy-enabled', style: { fontWeight: 500, cursor: 'pointer' } }, t('enabled')),
            ),
            h('p', { style: hint }, t('enabledHint')),
            h(
              'div',
              { style: field },
              h('label', { htmlFor: 'webfetch-proxy-url', style: label }, t('proxyUrl')),
              h('input', {
                id: 'webfetch-proxy-url',
                type: 'text',
                value: proxyUrl,
                placeholder: t('proxyUrlPlaceholder'),
                spellCheck: false,
                onChange: event => {
                  setProxyUrl(event.target.value)
                  setSaved(false)
                },
                style: input,
              }),
            ),
            h(
              'div',
              { style: field },
              h('label', { htmlFor: 'webfetch-proxy-noproxy', style: label }, t('noProxy')),
              h('input', {
                id: 'webfetch-proxy-noproxy',
                type: 'text',
                value: noProxy,
                spellCheck: false,
                onChange: event => {
                  setNoProxy(event.target.value)
                  setSaved(false)
                },
                style: input,
              }),
              h('p', { style: hint }, t('noProxyHint')),
            ),
            h(
              'div',
              { style: { borderTop: '1px solid var(--dsw-alias-border-l2)', marginTop: 22, paddingTop: 2 } },
              h('div', { style: { fontWeight: 600, fontSize: 14, marginTop: 16 } }, t('searchSection')),
              h(
                'div',
                { style: field },
                h('label', { htmlFor: 'webfetch-proxy-search-url', style: label }, t('searchUrl')),
                h('input', {
                  id: 'webfetch-proxy-search-url',
                  type: 'url',
                  value: searchUrl,
                  placeholder: t('searchUrlPlaceholder'),
                  spellCheck: false,
                  autoComplete: 'off',
                  onChange: event => {
                    setSearchUrl(event.target.value)
                    setSaved(false)
                  },
                  style: input,
                }),
                h('p', { style: hint }, t('searchUrlHint')),
              ),
              h(
                'div',
                { style: field },
                h('label', { htmlFor: 'webfetch-proxy-search-key', style: label }, t('searchApiKey')),
                h('input', {
                  id: 'webfetch-proxy-search-key',
                  type: 'password',
                  value: searchApiKey,
                  placeholder: t('searchApiKeyPlaceholder'),
                  spellCheck: false,
                  autoComplete: 'off',
                  onChange: event => {
                    setSearchApiKey(event.target.value)
                    setSaved(false)
                  },
                  style: input,
                }),
                h('p', { style: hint }, t('searchApiKeyHint')),
              ),
            ),
            h(
              'div',
              { style: actions },
              h(
                'button',
                { type: 'button', onClick: save, disabled: saving, style: button(saving) },
                saving ? t('saving') : t('save'),
              ),
              error === null ? null : h('button', { type: 'button', onClick: load, style: secondaryButton }, t('retry')),
            ),
            error === null ? null : h('div', { style: notice(false) }, error),
            saved ? h('div', { style: notice(true) }, t('saved')) : null,
          ),
        ),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'webfetch-proxy: dictionaries')
        const t = ctx.locale.bind(NS)
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: 30,
              locale: NS,
              label: () => t('title'),
            },
            ProxyIcon,
          ),
        )
        ctx.slots.inject('main', () =>
          ctx.slots.register(
            {
              name: 'main',
              key: PANEL_ID,
              locale: NS,
            },
            ProxyPanel,
          ),
        )
      },
    }
  },
})
