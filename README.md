# Cloudreve v4 MCP

Standalone [Model Context Protocol](https://modelcontextprotocol.io) server for [Cloudreve](https://cloudreve.org) **v4**. It authenticates with a registered **OAuth application** (authorization code + PKCE), then exposes a slim core toolset plus the full API via code mode over **stdio** for Cursor and other MCP clients.

Published on npm as [`cloudreve-mcp`](https://www.npmjs.com/package/cloudreve-mcp) — run it with `npx -y cloudreve-mcp` (see [Cursor MCP setup](#cursor-mcp-setup)).

## Features

- OAuth authorize / status / logout (server-side revoke) with secure local token storage
- Core file tools: list, search, properties, account/quota, download URL, download, upload, write text file, create directory, rename, move, copy, delete, list trash, restore, source URL, share URL
- Full remaining API via **code mode**: `cloudreve_search` + `cloudreve_execute` (`cr.*` helpers for shares lifecycle, workflow/tasks, remote download, archives, metadata, permissions, pins, versions, WebDAV accounts, cache helpers, and more, plus a raw `api()` escape hatch) — see [Token efficiency](#token-efficiency-code-mode)
- Cloudreve v4 File URIs (`cloudreve://my/...`) with friendly `/path` inputs

## Prerequisites

1. Node.js 20+
2. A Cloudreve **v4** site (this MCP uses `/api/v4/...`)
3. An **OAuth app** created in Cloudreve admin

## Register an OAuth app

In Cloudreve admin → OAuth applications, create an app with:

| Field | Value |
| --- | --- |
| App name | e.g. `Cursor Cloudreve MCP` |
| Client secret | Generate and store securely |
| Redirect URI | `http://127.0.0.1:53682/callback` (must match `CLOUDREVE_REDIRECT_URI`) |
| Scopes | At least `openid`, `profile`, `offline_access`, plus file scopes such as `Files.Read`, `Files.Write`, `Shares.Read`, `Shares.Write` (exact names depend on your Cloudreve build) |

Copy the **Client ID** and **Client Secret**. Do not commit them to git or share them publicly.

> `offline_access` is required to receive a refresh token.

## Cursor MCP setup

Add to `~/.cursor/mcp.json` (Windows: `%USERPROFILE%\.cursor\mcp.json`):

```json
{
  "mcpServers": {
    "cloudreve": {
      "command": "npx",
      "args": [
        "-y",
        "cloudreve-mcp"
      ],
      "env": {
        "CLOUDREVE_BASE_URL": "https://cloud.example.com",
        "CLOUDREVE_CLIENT_ID": "YOUR_CLIENT_ID",
        "CLOUDREVE_CLIENT_SECRET": "YOUR_CLIENT_SECRET",
        "CLOUDREVE_REDIRECT_URI": "http://127.0.0.1:53682/callback",
        "CLOUDREVE_SCOPES": "openid profile offline_access Files.Read Files.Write Shares.Read Shares.Write"
      }
    }
  }
}
```

Replace `https://cloud.example.com` and the OAuth placeholders with your own values. Endpoint overrides are optional; they are derived from `CLOUDREVE_BASE_URL` when omitted.

Reload MCP servers / restart Cursor, then call the **`authorize`** tool once. A browser window opens; after you approve, tokens are saved locally and other tools work.

### Run from the terminal

```bash
npx -y cloudreve-mcp
```

Set the same environment variables as in the Cursor `env` block before running.

### Fallback: run from GitHub (unreleased / pre-publish builds)

Current npm (12.x) defaults `allow-git=none` and refuses git-sourced packages, so the plain `npx -y github:SanderCokart/cloudreve-mcp` fails with `EALLOWGIT`. The working git form requires an explicit value — bare `--allow-git` would swallow `-y` as its value, so `=all` is required:

```bash
npx --allow-git=all -y github:SanderCokart/cloudreve-mcp
```

Prefer the npm package above for normal use. Do not use the GitHub `.tar.gz` archive URL: the archive install skips the package build on some platforms (notably Windows), so the `cloudreve-mcp` binary is missing.

## Environment

| Variable | Required | Description |
| --- | --- | --- |
| `CLOUDREVE_BASE_URL` | Yes | Your Cloudreve site, e.g. `https://cloud.example.com` |
| `CLOUDREVE_CLIENT_ID` | Yes | OAuth Client ID |
| `CLOUDREVE_CLIENT_SECRET` | Yes | OAuth Client Secret |
| `CLOUDREVE_AUTH_ENDPOINT` | No | Authorization endpoint (default: `{BASE}/session/authorize`) |
| `CLOUDREVE_TOKEN_ENDPOINT` | No | Token endpoint (default: `{BASE}/api/v4/session/oauth/token`) |
| `CLOUDREVE_REFRESH_ENDPOINT` | No | Refresh endpoint (default: `{BASE}/api/v4/session/token/refresh`) |
| `CLOUDREVE_USERINFO_ENDPOINT` | No | User-info endpoint (default: `{BASE}/api/v4/session/oauth/userinfo`) |
| `CLOUDREVE_REDIRECT_URI` | No | Default `http://127.0.0.1:53682/callback` |
| `CLOUDREVE_SCOPES` | No | Space-separated scopes (see defaults above) |
| `CLOUDREVE_DOWNLOAD_ROOT` | No | Local download root |
| `CLOUDREVE_CACHE_ROOT` | No | Local cache root |
| `CLOUDREVE_TOKEN_STORE` | No | Path to tokens JSON (mode 0600) |
| `CLOUDREVE_ALLOW_ADMIN` | No | Set `1` to enable `/api/v4/admin/*` operations in code mode (default off) |
| `CLOUDREVE_DISABLE_EXECUTE` | No | Set `1` to remove the `cloudreve_search`/`cloudreve_execute` tools entirely (core tools only) |

Tokens are stored under the platform config dir by default:

- Windows: `%APPDATA%/cloudreve-mcp/tokens.json`
- macOS: `~/Library/Application Support/cloudreve-mcp/tokens.json`
- Linux: `~/.config/cloudreve-mcp/tokens.json`

## First-run flow

```mermaid
sequenceDiagram
  participant Cursor
  participant MCP as CloudreveMCP
  participant Browser
  participant Cloudreve

  Cursor->>MCP: authorize
  MCP->>Browser: open /session/authorize (PKCE)
  Browser->>Cloudreve: user login + consent
  Cloudreve->>MCP: redirect code to localhost callback
  MCP->>Cloudreve: POST /api/v4/session/oauth/token
  Cloudreve->>MCP: access_token + refresh_token
  MCP->>MCP: persist tokens (0600)
  Cursor->>MCP: list_files / download_file / ...
  MCP->>Cloudreve: Bearer access_token on /api/v4/*
```

## Install from source (contributors)

```bash
git clone https://github.com/SanderCokart/cloudreve-mcp.git
cd cloudreve-mcp
npm install
npm run build
```

For local Cursor config, point `command` at `node` and `args` at the built `dist/index.js`, and set the same `env` block as above.

Copy `.env.example` for a local checklist of variables (do not commit a filled `.env`).

## Token efficiency (code mode)

Every registered MCP tool's schema is loaded into the model's context on every turn, so this server deliberately registers only a **slim core set** (22 tools, ~1.8k tokens measured) with short descriptions. The rest of the Cloudreve API — 75+ operations — lives server-side in an operation catalog (`src/api/operations.ts`) behind two tools, following the [Anthropic code-execution](https://www.anthropic.com/research/code-execution-with-mcp) / [Cloudflare Code Mode](https://blog.cloudflare.com/code-mode-mcp/) pattern:

- `cloudreve_search({query})` — keyword-searches the catalog and returns matching `cr.*` signatures on demand. Nothing is paid upfront.
- `cloudreve_execute({code})` — runs JavaScript server-side against `cr.*` helpers (e.g. `await cr.searchFiles({name: "report"})`, `await cr.createArchive({...})`), looping/filtering in the server process so only `console.log` output and the return value enter the model's context. `cr.help()` lists operations from inside code. A raw `api(method, path, {query, body})` escape hatch covers any endpoint without a helper; `/admin/*` paths require `CLOUDREVE_ALLOW_ADMIN=1`.

Trade-off, per published benchmarks: code mode wins when a task batches several calls or large results; single simple calls are cheaper as direct core tools — which is why everyday file operations stay core and the long tail goes through execute. The sandbox withholds `process`/`require`/`fetch`, caps/​times out executions, and can be removed with `CLOUDREVE_DISABLE_EXECUTE=1`, but model-written code should still be treated as trusted local code (this server already runs with your OAuth token on your machine).

> **Migration from ≤1.0.x:** the standalone `get_file_id`, `cache_*` (list/write-text/presign/download-to-cache/upload-from-cache), and `to_file_uri` tools were folded into code mode (`cr.getFileId`, `cr.cacheList`, `cr.cacheWriteText`, `cr.cachePresign`, `cr.downloadToCache`, `cr.uploadFromCache`) to keep the upfront schema small.

## Tool notes

- Paths may be `/docs/a.md` or full `cloudreve://my/docs/a.md` (`cloudreve://trash/...` works for `list_files`)
- `upload_file.remote_path` must include the **filename**
- `download_file.local_path` is **relative** to `CLOUDREVE_DOWNLOAD_ROOT` and cannot escape it
- Upload supports **local** / **relay** policies fully (streaming chunks); OneDrive complete callbacks are wired, generic pre-signed object-storage completion is best-effort
- Cache helpers (`cr.cache*` in code mode) operate only under `CLOUDREVE_CACHE_ROOT`
- Compatibility (verified live against Cloudreve **4.15.0 community**): a few newer-server operations (`listStoragePolicies`, `listNodes`, `mountStoragePolicy`, `listActivities`, `relocatePolicy`) return 404 there, and file-permission endpoints are Pro-only. Everything else above was exercised end-to-end (files, search, trash/restore, shares, archives, tasks, remote download, DAV accounts, metadata, pins, cache) inside a disposable test folder.

## Development

```bash
npm run typecheck
npm test
npm run dev
npm run smoke            # spawn local dist/index.js, assert initialize + tools/list
npm run smoke:published  # spawn `npx -y cloudreve-mcp@latest` (use a clean npm cache to prove it cold)
```

For a clean-cache smoke test of the published name:

```bash
npm_config_cache="$(mktemp -d)" node scripts/smoke.mjs --spec cloudreve-mcp@latest
```

## Publishing (maintainers)

Releases publish the unscoped npm package `cloudreve-mcp` (prebuilt `dist/` ships in the tarball; `typescript`/`@types/node` are dev-only so registry installs never need to build):

1. Bump `version` in `package.json` and the `serverInfo` version in `src/tools/register.ts` to the same value.
2. Commit, then tag and push: `git tag v<version> && git push origin v<version>`.
3. The [publish workflow](.github/workflows/publish.yml) verifies the tag matches `package.json`, runs typecheck/tests, smoke-tests the packed tarball via `npx` from a clean cache, then runs `npm publish --provenance --access public`.
4. One-time setup: create an npm **Automation** access token and add it as the `NPM_TOKEN` repository secret in GitHub (Settings → Secrets and variables → Actions). Never commit the token. The [smoke-published workflow](.github/workflows/smoke-published.yml) (weekly) re-runs the clean-cache `npx -y cloudreve-mcp@latest` check so a future npm default change is caught.

## License

Apache-2.0
