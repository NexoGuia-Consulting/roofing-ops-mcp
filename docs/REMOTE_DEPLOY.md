# Remote deployment on Cloudflare Workers

This guide publishes the server so that a team can use it from Claude, ChatGPT
and other apps without installing anything. The free plans of Workers and
Cloudflare Access are enough for a small team.

> **Replace the placeholders with your own resources.** Every address, email
> and id in this guide and in `wrangler.jsonc` is a placeholder. Nothing here
> points to a running server.

- [How access works](#how-access-works)
- [Install](#install)
- [Connect the apps](#connect-the-apps)
- [Operate](#operate)
- [Troubleshooting](#troubleshooting)
- [Tests](#tests)

## How access works

```mermaid
flowchart LR
  app["AI app"] -- "OAuth token" --> worker["Worker<br/>/mcp"]
  app -. "sign-in" .-> access["Cloudflare Access<br/>(work email)"]
  access -. "verified email" .-> worker
  worker -- "API key" --> jn[("JobNimbus")]
  worker --- sql[("D1: audit, usage, drafts")]
  worker --- kv[("KV: OAuth grants")]
```

- **Two filters.** The Access policy decides who can sign in. The `USER_ROLES`
  secret decides which profile each email has. An email that is not in it is
  refused, even after a correct sign-in.
- **Immediate changes.** The profile is read on every request. Removing an email
  from `USER_ROLES` cuts access at once.
- **Sessions.** The access token lasts one hour and the app renews it. A session
  ends after 30 days without use.
- **Known apps only.** A sign-in is sent back only to `claude.ai`, `claude.com`,
  `chatgpt.com` and the user's own computer (`localhost`, `127.0.0.1` or
  `[::1]`, any port). This stops consent phishing: without it, a stranger could
  register an app that sends a coworker's sign-in to another site.
- **Verified apps.** An app may identify itself with a Client ID Metadata
  Document, an HTTPS address where it publishes its name and redirect
  addresses. The server fetches and validates it, and the consent page shows
  its host as verified. Other apps register dynamically, and the page says that
  their name is not verified.
- **The API key** is a Worker secret. It never reaches a person or an app.
- **Audit.** Every write and every file download is logged before it happens.
  The log keeps record IDs, Podium draft IDs and masked recipients. It keeps
  no message text and no full arguments. See
  [SECURITY.md](../SECURITY.md#private-data). If the log fails, the write is
  not sent.

JobNimbus shows every write as made by the owner of the API key. The audit log
is the place to see who asked for it.

## Install

You need a Cloudflare account, Node.js 22.14 or later in the 22 line, or 24 or
later, pnpm, and a JobNimbus API key whose Access Profile allows only what
your profiles need.

### 1. Prepare a private configuration

Keep the real ids out of git. `wrangler.local.jsonc` is already ignored:

```bash
pnpm install
pnpm check
cp wrangler.jsonc wrangler.local.jsonc
npx wrangler login
```

Every command below uses that copy, through `-c wrangler.local.jsonc`.

### 2. Choose the address

With the default `workers_dev` setting, the server will be at:

```text
https://roofing-ops-mcp.<subdomain>.workers.dev
```

`<subdomain>` is the one shown in the Cloudflare dashboard, under Workers &
Pages. A custom domain works too. Put the address in `PUBLIC_URL`.

### 3. Create the sign-in application

In the Cloudflare dashboard, open Zero Trust and add an Access application of
type **SaaS** with the **OIDC** protocol:

- Redirect URL: `https://roofing-ops-mcp.<subdomain>.workers.dev/callback`
- Scopes: `openid`, `email`, `profile`
- PKCE: on
- Policy: allow your team's emails

Copy the client id, the client secret and the issuer. The issuer goes in
`ACCESS_ISSUER`; the other two are secrets.

### 4. Create the storage

```bash
npx wrangler kv namespace create OAUTH_KV
npx wrangler d1 create roofing-ops-mcp-audit
```

Put the two ids in `wrangler.local.jsonc`, in place of
`REPLACE_WITH_OAUTH_KV_ID` and `REPLACE_WITH_AUDIT_DB_ID`. Then create the
tables:

```bash
npx wrangler d1 migrations apply roofing-ops-mcp-audit --remote -c wrangler.local.jsonc
```

| Table | Holds | If it fails |
|---|---|---|
| `audit_log` | One row per write or file download | The write is not sent |
| `tool_usage` | One row per tool call, without arguments | Nothing stops |
| `pending_drafts` | Podium drafts, encrypted, for 15 minutes | Podium drafts are unavailable |
| `jobnimbus_confirmations` | Digest, verified email and expiry for pending JobNimbus drafts | Draft creation and confirmation fail closed |

Existing installations also need [migration 0005](../migrations/0005_jobnimbus_confirmations.sql)
before switching Workers. It adds a table and expiry index and leaves
existing logs and Podium drafts intact. Keep one D1 database per account
across Worker requests and restarts. Retire old Worker versions that still
accept fingerprint-only confirmations. Refresh tool schemas and request new
JobNimbus drafts. See [failure behavior](ARCHITECTURE.md#draft-and-confirm).

### 5. Store the secrets

```bash
npx wrangler secret put JOBNIMBUS_API_KEY -c wrangler.local.jsonc
npx wrangler secret put ACCESS_CLIENT_ID -c wrangler.local.jsonc
npx wrangler secret put ACCESS_CLIENT_SECRET -c wrangler.local.jsonc
openssl rand -hex 32 | npx wrangler secret put CONSENT_SECRET -c wrangler.local.jsonc
npx wrangler secret put USER_ROLES -c wrangler.local.jsonc
```

`USER_ROLES` is a JSON object from email to profile:

```json
{ "owner@summit-roofing.example": "ops", "teammate@summit-roofing.example": "readonly" }
```

| Optional secret | Purpose |
|---|---|
| `PODIUM_CLIENT_ID`, `PODIUM_CLIENT_SECRET`, `PODIUM_TOKEN_KEY`, `PODIUM_ADMINS` | Connect Podium: see [PODIUM.md](./PODIUM.md) |
| `EXTRA_REDIRECT_HOSTS` | More HTTPS hosts that may receive a sign-in |

### 6. Deploy

```bash
npx wrangler deploy -c wrangler.local.jsonc --var BUILD_COMMIT:$(git rev-parse --short HEAD)
```

`BUILD_COMMIT` is optional. `ops_connection_info` shows it, so you can tell
which version is running. The home page of the server shows the address to give
to the apps.

## Connect the apps

The connector address is `https://roofing-ops-mcp.<subdomain>.workers.dev/mcp`.

- **Claude** (web, desktop and phone): add a custom connector with that address.
- **ChatGPT**: create a connector in developer mode, with OAuth.
- **Claude Code**:
  `claude mcp add --transport http roofing-ops https://roofing-ops-mcp.<subdomain>.workers.dev/mcp`
- **Cursor** registers a `cursor://` address, which the server refuses. Use the
  local server there: see [CLIENTS.md](./CLIENTS.md).

Ask for `ops_connection_info` first. It shows the profile that was assigned.

## Operate

**Change someone's access.** Store `USER_ROLES` again, with the full list. No
deploy is needed.

**Read the audit log:**

```bash
npx wrangler d1 execute roofing-ops-mcp-audit --remote -c wrangler.local.jsonc --command \
  "SELECT started_at, email, action, target_id, outcome FROM audit_log ORDER BY started_at DESC LIMIT 50"
```

An outcome of `pending` or `unconfirmed` means that it is not known whether the
change was applied. Check the record before repeating it.

**Join one tool call with its writes.** Both tables carry the same `trace_id`
for one call:

```bash
npx wrangler d1 execute roofing-ops-mcp-audit --remote -c wrangler.local.jsonc --command \
  "SELECT u.tool, a.action, a.outcome, u.trace_id FROM tool_usage u LEFT JOIN audit_log a ON a.trace_id = u.trace_id ORDER BY u.started_at DESC LIMIT 20"
```

**See which protocol version each client uses.** Only a request that reaches
protocol dispatch writes one log line with the era, the version and the
method, and no email or arguments. A request refused earlier (sign-in, role,
server configuration) writes none:

```bash
npx wrangler tail --search mcp_request --format pretty -c wrangler.local.jsonc
```

**Change a per-person limit.** Change both `PERSON_LIMITS_PER_MINUTE` in
`src/mcp/permissions.ts` and the binding in `wrangler.jsonc` (a test fails when
they differ), then copy the binding to `wrangler.local.jsonc`, the file you
deploy. Each `namespace_id` must be unique in the Cloudflare account.

**Rotate the API key.** Create the new key, store it with `wrangler secret put`,
then revoke the old one.

**Update the code.** Run `pnpm check`, apply new migrations **before** the
deploy, then deploy. The audit log fails closed, so a missing column would stop
every write.

**Go back.** `npx wrangler rollback -c wrangler.local.jsonc`.

**Watch the CPU time.** The free plan allows 10 ms per request. The tool list is
built once per isolate and reused. `pnpm exec tsx scripts/bench-tools-list.mjs`
measures it without any network; compare its numbers only with another run on
the same computer.

## Troubleshooting

### An app cannot connect

The app reports that it could not register, or a page says "This app cannot
sign in". The app sends sign-ins to an address that is not on the list of known
apps. Each refusal writes one log line with the step (`register`, `authorize`,
`consent`, `callback` or `error_redirect`) and the refused addresses, as scheme
and host only:

```bash
npx wrangler tail --search redirect_refused --format pretty -c wrangler.local.jsonc
```

If you recognize the app and its addresses are HTTPS, add every host that the
line names, without a code change:

```bash
echo 'insiders.vscode.dev,vscode.dev' | npx wrangler secret put EXTRA_REDIRECT_HOSTS -c wrangler.local.jsonc
```

These are exact host names: no scheme, path or wildcard. Do not add a host you
do not recognize; it may be the attack that the list exists to stop. A custom
scheme such as `cursor://` needs a code change in
`src/remote/redirect-allowlist.ts`.

### This app could not be verified

The app identifies itself with a metadata document that could not be read or is
not valid. The server never falls back to the app's name alone. For the known
apps, a short outage of their site is covered by the last valid copy, at most
24 hours old. Try again from the app.

### Account without access

The person signed in correctly, but their email is not in `USER_ROLES`.

### The message card does not open

An error such as "ui.domain mismatch" means that the app calls the server at a
slightly different address than the one used for the card. The address is
compared exactly, including a final slash.

### A call was refused by a limit

Those calls are in the audit log with the action `rate_limited` and the bucket
in `detail`.

## Tests

`pnpm test` covers roles, sign-in, audit and the routing of both protocol eras
in Node. `pnpm test:workers` runs the Worker inside the Workers runtime with a
local database and a fake JobNimbus. `pnpm check` runs both, and
`pnpm worker:check` bundles the Worker without publishing it. `pnpm smoke:worker` starts the Worker locally with fictional secrets and checks that `/` answers and that `/mcp` refuses a request without a token.
