# base14 Scout Pi Plugin

Query [base14 Scout](https://base14.io/) directly from the [Pi coding agent](https://pi.dev/) through the Scout MCP server. Ask about logs, traces, metrics, service topology, dependencies, alerts, APM, RUM, and system health in natural language.

## Prerequisites

- A base14 Scout account with MCP access enabled
- The [Pi coding agent](https://pi.dev/)

## Getting started

Install the plugin, restart Pi, and open the connection screen:

```bash
pi install npm:@base14/pi-plugin
```

Or load it locally during development:

```bash
pi -e ./scout.ts
```

Then run:

```text
/scout
```

Choose **base14 Scout Cloud (organization + region)** — enter your organization slug (e.g. `acme`) and select your region (`use1`, `euw1`, `aps1`, `as1`, or another region code) — or choose **Custom Scout MCP URL** for BYOC, self-hosted, or local `scout-api` deployments (`http://localhost:8080/mcp/v1`).

Complete browser sign-in. Pi verifies your organization identity and MCP connection, then saves the connection. Your first connection automatically becomes the default for new sessions.

Now ask a Scout question:

```text
Show me error logs for the checkout service from the last 15 minutes.
```

```text
Give me a system health summary and list any firing alerts.
```

Credentials are reused across projects and tokens refresh silently. Ordinary queries never launch browser sign-in. If authorization expires or is revoked, open `/scout` and choose **Sign in again**.

## One organization or several

With one saved connection, `/scout` shows a concise menu to check connectivity, view details, sign in again, or add another organization.

Choose **Connect another organization** to add additional organizations or regions. Existing credentials and your default connection are preserved. With multiple connections saved, `/scout` opens a searchable picker:

- Type to filter by organization, region, label, or host.
- Use arrow keys and **Enter** to switch this session's connection.
- Press **Tab** for connection details: defaults, project selection, default telemetry tier (`production` / `staging`), label, sign-in, sign-out, or removal.
- Press **Escape** to close without switching.

Switching applies only to the current Pi session. Resuming or branching a session restores its saved selection. **Use by default for new sessions** updates the global default; **Use for this project** writes `.pi/scout.json` (in trusted projects).

## Commands and agent tools

### Slash commands

- `/scout` (aliases: `/scout setup`, `/scout configure`, `/scout config`) — open the interactive connection manager
- `/scout status` — show the active Scout organization and saved connection state
- `/scout check` — verify connectivity and count available Scout MCP tools without starting browser sign-in

### Agent tools

- **`scout`** — lazy proxy tool that discovers (`{ list: true }` or `{ query: "<keywords>" }`) and invokes upstream Scout MCP tools (`{ tool: "<name>", args: { ... } }`). When Pi's `codemode` or `tool_search` is active, upstream Scout tools are registered natively under the `mcp__scout` namespace (alias `scout`) and the proxy tool is hidden automatically unless an external `scout` server is already configured in `mcp.json`.
- **`scout_config`** — reports saved connection state, probes connectivity (`action: "check"`), or switches this session to another saved connection (`action: "switch"`, `profileId: "..."`). Never initiates interactive browser login.

## Dual data source (production / staging tiers)

For Scout deployments split across separate production and staging ClickHouse clusters, you can configure an optional **default tier** (`production` or `staging`) per connection in `/scout` → **Connection details** → **Set default tier** (or per project in `.pi/scout.json`). When set, the plugin automatically supplies `tier` on Scout MCP tools that accept it unless explicitly overridden in the tool call.

## Headless & CI usage (client credentials / token)

Instead of interactive browser OAuth, you can authenticate using a base14 Scout API key (OAuth 2.0 client credentials grant, created at `https://console.base14.io/<your-org>/api-keys`):

```bash
export SCOUT_CLIENT_ID=<your-client-id>
export SCOUT_CLIENT_SECRET=<your-client-secret>
```

The plugin automatically discovers your realm's OIDC token endpoint via `/.well-known/oauth-protected-resource/mcp/v1`. For custom setups without `.well-known` discovery, you can also set:

- `SCOUT_TOKEN_URL` — explicit OIDC token endpoint URL
- `SCOUT_AUTH_URL` — Keycloak base URL (defaults to `https://id.base14.io`)
- `SCOUT_ACCOUNT_SLUG` (or `SCOUT_ORG`) — realm slug fallback

Alternatively, set `SCOUT_ACCESS_TOKEN` to supply a pre-minted Bearer token.

When environment credentials are present, `/scout` offers **Use credentials from the environment**. Environment credentials are saved as the connection's auth mode and never silently override an OAuth connection.

## Storage and security boundaries

Default state directory: `~/.pi/agent/scout/` (respecting `PI_CODING_AGENT_DIR`).

- `scout.json` — saved connection metadata and global default (no credentials).
- `scout-oauth/profiles/<store-id>/<host>/credentials.json` — OAuth client registration and tokens, stored with `0700` directory and `0600` file permissions, symlink checks, atomic writes, and cross-process locking (`proper-lockfile`).
- `.pi/scout.json` (in trusted projects) — selects a local saved profile `{ "profileId": "<uuid>", "defaultTier"?: "production" | "staging" }`. Project files cannot inject credentials or untrusted server URLs.

OAuth uses the official `@modelcontextprotocol/sdk` for RFC 9728 protected-resource discovery, Dynamic Client Registration (DCR), PKCE, and silent token refresh. Callbacks default to `http://localhost:19877/callback` (overridable with `SCOUT_OAUTH_CALLBACK_PORT`).

Before executing tools, the plugin verifies the authenticated Keycloak realm/issuer against the saved connection identity. Custom non-`*.api.<region>-scout.base14.io` endpoints require explicit confirmation during setup, and plaintext `http://` is permitted only for loopback (`localhost` / `127.0.0.1`).

## Development

```bash
npm install
npm run typecheck
npm test
```
