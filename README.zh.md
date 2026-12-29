# dsh-webfetch-proxy

[English](README.md) | 中文

一个 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh`）插件：让 `web_fetch` 工具通过可配置的 HTTP(S) 代理抓取网页，并在左侧栏提供代理设置面板。

## 工作原理

- 宿主部分注册 id 为 `proxy-http` 的 WebFetchProvider。
- `cordis.patch.yml` 把 `web` 的 `fetchProvider` 指向 `proxy-http`，因此面向模型的 `web_fetch` 工具会通过该 provider 抓取网页。
- 只有网页抓取经过代理。进程级 undici dispatcher 不会被替换，模型请求、MCP 等其他出站流量保持直连。
- 关闭代理时，provider 使用与内置抓取器一致的策略直接抓取。
- provider 的 `ready()` 决定是否向模型提供 `web_fetch`：`always` 始终提供；`prefer-search` 在当前模型 route 的 `ctx.web.searchReady()` 报告搜索可用时隐藏 `web_fetch`，让模型先用 `web_search`，搜索不可用时再回退到 `web_fetch`；`disabled` 始终隐藏，且直接调用 `fetch()` 会以 `WEB_FETCH_DISABLED` 报错。
- 客户端部分在左侧栏面板列表中添加「网页抓取代理」入口。面板通过需要认证的 `connection.fetch` 路由（`/api/dsh-webfetch-proxy/config`）读取和保存设置，设置保存在当前 profile 自己的配置补丁层中。

## 环境要求

- DSH `>=0.3.0-rc.5 <0.4.0 || >=0.4.0-alpha.1 <0.5.0`，带 Web 客户端
- Node.js `^24.22.3 || >=26.13.1`

## 安装

从 npm 安装（发布后）：

```sh
dsh plugin --profile <profile> add dsh-webfetch-proxy
```

直接从 GitHub 安装：

```sh
dsh plugin --profile <profile> add github:PhysicalMouse/dsh-webfetch-proxy
```

安装完成后重启 DSH（或强制刷新 Web 界面）。

## 使用

1. 打开左侧栏面板列表，选择 **网页抓取代理**（英文界面为 "Web fetch proxy"）。
2. 选择 **web_fetch 模式**：**始终可用（走代理或直连）**（默认）、**优先使用 Token 搜索** 或 **禁用 web_fetch**。
3. 打开 **启用代理**，填写代理地址，例如 `http://127.0.0.1:7890`。代理地址仅支持 `http://` 或 `https://`。
4. 按需修改「不走代理的地址」（逗号分隔，例如 `127.0.0.1, localhost, ::1, 192.168.0.0/16, .internal.example`）。回环地址（`localhost`、`*.localhost`、`127.0.0.0/8`、`::1`）始终直连；IPv4 和 IPv6 的 CIDR 网段按前缀匹配；以点开头或普通域名条目同时匹配其子域名；`*` 表示所有主机都绕过代理。
5. 点击 **保存**。下一次 `web_fetch` 调用即使用新设置。

保存的值位于当前 profile 的配置补丁层。`cordis.patch.yml` 中的默认值：

| 键 | 默认值 | 含义 |
| --- | --- | --- |
| `enabled` | `false` | 是否让 `web_fetch` 请求经过代理 |
| `proxyUrl` | `''` | HTTP(S) 代理地址 |
| `webFetchMode` | `always` | `web_fetch` 可用模式：`always`、`prefer-search` 或 `disabled` |
| `noProxy` | `127.0.0.1`、`localhost`、`::1`、`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`169.254.0.0/16`、`fc00::/7`、`fe80::/10` | 绕过代理的本地、内网和链路本地地址 |

默认绕过列表覆盖回环地址、RFC 1918 内网网段、IPv4 链路本地地址、IPv6 唯一本地地址（`fc00::/7`）和 IPv6 链路本地地址（`fe80::/10`）。`100.64.0.0/10`（CGNAT / Tailscale）或 `.local`（mDNS）等条目默认不包含，如有需要可在面板中手动添加。

`prefer-search` 模式下，provider 的 `ready(llmProvider)` 会按当前模型 route 查询 `ctx.web.searchReady(llmProvider)`，并要求至少注册了一个搜索 provider。结果为可用时隐藏 `web_fetch`，让模型优先使用 `web_search`（Token 自带的 DeepSeek 搜索）；搜索不可用时 `ready()` 恢复为 true，`web_fetch` 作为回退重新可用。

## 抓取策略

`proxy-http` provider 保持与内置 `http` provider 相同的策略：

- 仅允许 `http:` 和 `https:` 目标 URL；拒绝 URL 中内嵌的凭据；URL 最大长度 2048。
- 仅在重定向目标同源时手动跟随，最多 5 跳。跨源重定向会返回 `WEB_REDIRECT_BLOCKED`，需要对新的 URL 直接重试。
- 超时 30 秒，响应最大 5,000,000 字节，正文截断至 100,000 字符。
- 内容类型：HTML/XHTML、`text/*`、JSON 和 XML（含 `+json` / `+xml`）；字符集从 `Content-Type` 头读取。
- 请求的 User-Agent 为 `deepseek-harness/0.0.1`。
- `webFetchMode` 为 `disabled` 时，`fetch()` 直接抛出 `WEB_FETCH_DISABLED`，不会发起请求。

## 文件

| 文件 | 作用 |
| --- | --- |
| `index.js` | 宿主插件：注册 `proxy-http` 抓取 provider 和 `/api/dsh-webfetch-proxy/config` 路由 |
| `client.js` | 浏览器端 bundle：侧栏入口和设置面板 |
| `cordis.patch.yml` | Bundle 补丁：插入宿主行并把 `web.fetchProvider` 设为 `proxy-http` |
| `locale/en.json`、`locale/zh.json` | 面板元数据 |
| `icon.svg` | 插件图标 |

纯 JavaScript，无构建步骤。使用 `pnpm install` 安装依赖。

## License

MIT
