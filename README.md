# dsh-webfetch-proxy

English | [中文](README.zh.md)

A plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`) that routes `web_fetch` page requests through a configurable HTTP(S) proxy, with a sidebar panel for the proxy settings.

## How it works

- The Host half registers a WebFetchProvider with id `proxy-http`.
- `cordis.patch.yml` points the `web` seam's `fetchProvider` at `proxy-http`, so the model-facing `web_fetch` tool retrieves pages through this provider.
- Only page fetches use the proxy. The process-wide undici dispatcher is not replaced, so model requests, MCP and other outbound traffic stay direct.
- When the proxy is disabled, the provider fetches directly with the same retrieval policy as the built-in fetcher.
- The client half adds a **Web fetch proxy** entry to the left sidebar panel list. The panel reads and saves settings through an authenticated `connection.fetch` route (`/api/dsh-webfetch-proxy/config`), persisted in the profile's own config patch layer.

## Requirements

- DSH `>=0.3.0-rc.5 <0.4.0 || >=0.4.0-alpha.1 <0.5.0` with the web client
- Node.js `^24.22.3 || >=26.13.1`

## Install

From npm (after publishing):

```sh
dsh plugin --profile <profile> add dsh-webfetch-proxy
```

Directly from GitHub:

```sh
dsh plugin --profile <profile> add github:PhysicalMouse/dsh-webfetch-proxy
```

Restart DSH (or hard-reload the web UI) after installing.

## Usage

1. Open the left sidebar panel list and choose **Web fetch proxy** (中文界面为「网页抓取代理」).
2. Turn on **Enable proxy** and enter the proxy URL, e.g. `http://127.0.0.1:7890`. Only `http://` and `https://` proxy URLs are accepted.
3. Optionally edit the bypass list (comma separated, e.g. `127.0.0.1, localhost, ::1, 192.168.0.0/16, .internal.example`). Loopback (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`) always stays direct; IPv4 and IPv6 CIDR entries are matched by prefix; a leading-dot or plain domain entry also matches its subdomains; `*` bypasses the proxy for every host.
4. Click **Save**. The next `web_fetch` call uses the new settings.

Saved values live in the profile's config patch layer. Defaults from `cordis.patch.yml`:

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `false` | Route `web_fetch` requests through the proxy |
| `proxyUrl` | `''` | HTTP(S) proxy URL |
| `noProxy` | `127.0.0.1`, `localhost`, `::1`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `fc00::/7`, `fe80::/10` | Local, private and link-local addresses that bypass the proxy |

The default bypass list covers loopback, RFC 1918 private networks, IPv4 link-local, IPv6 unique local (`fc00::/7`) and IPv6 link-local (`fe80::/10`). Entries such as `100.64.0.0/10` (CGNAT / Tailscale) or `.local` (mDNS) are not included by default and can be added in the panel if needed.

## Retrieval policy

The `proxy-http` provider keeps the same policy as the built-in `http` provider:

- Only `http:` and `https:` target URLs; URLs with embedded credentials are rejected; maximum URL length 2048.
- Redirects are followed manually only when same-origin, up to 5 hops. A cross-origin redirect returns `WEB_REDIRECT_BLOCKED` and must be retried against the new URL directly.
- 30 second timeout, maximum 5,000,000 response bytes, body truncated to 100,000 characters.
- Content types: HTML/XHTML, `text/*`, JSON and XML (including `+json` / `+xml`); charset is read from the `Content-Type` header.
- Requests are sent with the `deepseek-harness/0.0.1` User-Agent.

## Files

| File | Role |
| --- | --- |
| `index.js` | Host plugin: registers the `proxy-http` fetch provider and the `/api/dsh-webfetch-proxy/config` route |
| `client.js` | Browser bundle: sidebar entry and settings panel |
| `cordis.patch.yml` | Bundle patch: inserts the host row and sets `web.fetchProvider: proxy-http` |
| `locale/en.json`, `locale/zh.json` | Panel metadata |
| `icon.svg` | Plugin icon |

Plain JavaScript, no build step. Install dependencies with `pnpm install`.

## License

MIT
