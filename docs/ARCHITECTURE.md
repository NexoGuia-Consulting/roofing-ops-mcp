# Architecture

One code base, two runtimes. The tools, the JobNimbus client, the Podium
client and the business rules are shared; what differs is how a request
arrives and how the person behind it is known.

```mermaid
flowchart LR
  desktop["Desktop client<br/>(stdio)"] --> local["Local process<br/>src/index.ts"]
  web["Claude, ChatGPT<br/>(HTTPS + OAuth)"] --> worker["Cloudflare Worker<br/>src/remote/worker.ts"]
  local --> server["MCP server<br/>src/server.ts"]
  worker --> server
  server --> tools["Tools, filtered by profile<br/>src/mcp, src/podium/tools.ts"]
  tools --> jn["JobNimbus client"]
  tools --> pod["Podium client"]
  jn --> jnapi[("JobNimbus API")]
  pod --> podapi[("Podium API")]
  worker --- store[("KV: tokens<br/>SQL: audit, usage, drafts")]
```

| | Local | Remote |
|---|---|---|
| Transport | stdio | Streamable HTTP, stateless |
| MCP versions | 2025-era (`initialize`) | 2026-07-28 and 2025-era |
| Who is the user | The person at the computer | A verified email |
| Profile from | `OPS_MCP_PROFILE` | `USER_ROLES`, on every request |
| Podium | Only in demo mode | When configured |
| Audit, usage log, limits | No | Yes |

Both use version 2 of the MCP TypeScript SDK (`@modelcontextprotocol/server`).

## Code map

| Path | Responsibility |
|---|---|
| `src/server.ts` | Builds the MCP server, its instructions and the cached tool list |
| `src/config.ts` | Reads and checks the environment; the upstream address is pinned |
| `src/mcp/` | Permission profiles, limit rules and JobNimbus tool registration |
| `src/jobnimbus/` | JobNimbus client, sanitizers, search, reports and drafts |
| `src/podium/` | Podium client, OAuth tokens, stored drafts and tools |
| `src/business/` | The business profile and the rules built from it |
| `src/remote/` | The Worker: sign-in, OAuth, roles, audit and Podium connection |
| `src/ui/` | The message card (MCP Apps), one HTML file with no external origin |
| `src/demo/` | The in-memory JobNimbus and Podium, and the fictional data |

## A remote request

1. The OAuth provider checks the access token and yields the verified email.
2. `USER_ROLES` gives the profile for that email. No entry, no access.
3. The protocol era decides the handler. A 2026-07-28 request goes to the SDK's
   `createMcpHandler`; an older one goes to its stateless HTTP transport. The
   SDK's own `isLegacyRequest` chooses, so the routing and the SDK cannot
   disagree.
4. A new server is built with only the tools of that profile.
5. The per-person limiter counts the call. Over the limit, the tool does not
   run.
6. The tool validates its input, calls the upstream API and returns only
   allow-listed fields.
7. A usage row is written after the answer: tool, email, duration and outcome.

Building a server per request would be expensive if it also rebuilt the tool
list. The list is built once per isolate and per combination of profile and
Podium scopes, and reused. `scripts/bench-tools-list.mjs` measures it without
any network.

## Draft and confirm

JobNimbus contact, job and work order creation, job field updates and
contact renames use this flow. The host must show the preview and obtain
approval. The server cannot verify that a person said yes.

```mermaid
sequenceDiagram
  participant User
  participant Assistant
  participant Server
  participant Store
  participant API as JobNimbus
  Assistant->>Server: tool(fields)
  Server->>API: read current state
  Server->>Store: save a pending authorization
  Server-->>Assistant: draft + draft_id
  Assistant->>User: show the draft
  User->>Assistant: approve it
  Assistant->>Server: tool(fields, confirm, draft_id)
  Server->>API: repeat validation
  alt fingerprint changed
    Server-->>Assistant: blocked_changed_since_draft + new draft for approval
  else checks pass
    Server->>Store: consume one matching unexpired authorization
    alt consumed and required audit insert succeeded
      Server->>API: send one POST or PUT
      Server-->>Assistant: report outcome and any verification
    else unavailable or refused
      Server-->>Assistant: no write from this call
    end
  end
```

**Check create results.** For contacts, jobs and work orders, `created` and
an `ok` audit row record HTTP acceptance. An empty reply or invalid or missing
ID yields `verified: false` and a lookup warning. Search by contact details,
job address or the parent job before considering another approval. The
original approval stays spent. A returned ID alone does not prove persistence.
Only work orders have a separate read-back in these three flows.

**Detect changes.** The first nine characters of a JobNimbus `draft_id`
retain the existing short fingerprint. Creates bind the prepared body and
the sorted IDs of every possible duplicate, and the answer lists all of
them. A returned record without a usable ID makes the check incomplete,
which blocks the confirmation. Updates include the target, relevant current
values and proposed fields. Work orders also include acknowledgments and
same-day work order IDs. Unrelated edits may leave the fingerprint intact.
The server repeats the checks, including duplicate and acknowledgment
requirements. A mismatch returns a fresh preview for separate approval.

**Reserve once.** Each preview adds an underscore and a random UUID without
hyphens. [The confirmation code](../src/jobnimbus/confirmations.ts) derives
a SHA-256 key from the entire ID, action and full fingerprint inputs. Even
a short fingerprint collision cannot substitute different content. No raw
record or usable draft ID goes into the store. An old fingerprint alone
cannot authorize a write. Request a new preview after upgrading and refresh
cached tool schemas. An `unchanged` result retains its old informational
fingerprint and grants no authorization.

- **Local stdio and demo** keep pending keys in the server's JobNimbus
  client. The expiry check and map deletion run synchronously. One server
  represents one local user. Restarting discards all pending keys. Separate
  processes have independent stores.
- **Workers** bind keys to the normalized, verified email. Every request
  checks the current role. All instances for one account must share
  `AUDIT_DB` with [migration 0005](../migrations/0005_jobnimbus_confirmations.sql).
  A single conditional `DELETE` matches the key and owner and requires
  `expires_at` to be strictly later than D1's clock at statement execution.
  Both values are Unix milliseconds. A draft that expires while the
  statement is queued is rejected before write auditing.
  Only a successful result with one row changed permits the attempt. Worker
  restarts retain pending rows. Both stores expire entries after 15 minutes
  and clear expired entries when saving a new draft.

**After reservation.** A Worker must insert one `pending` audit row before
calling JobNimbus. A storage failure blocks this call. A crash or audit
failure after consumption can leave a spent draft with no provider write.
The reservation is never restored, even on rejection (`failed`), timeout
or an unreadable response (`unconfirmed`). A successful response records
`ok`. If the final audit update fails, the row stays `pending`. A replay
cannot determine whether a previous attempt took effect. Check JobNimbus
before drafting again and never retry automatically.

The limit is one outbound attempt per issued ID. Separately approved drafts
can each write, including identical ones. The provider can change between
validation and the write. See the [local](../tests/jobnimbus-confirmations.test.ts)
and [Workers](../tests/workers/jobnimbus-confirmations.test.ts) tests.
[Podium drafts](PODIUM.md#rules-for-sending) use a separate encrypted store. [Contact upserts](PODIUM.md#contact-approval)
share that store and recheck the match for each channel before consumption.

## Business profile

Everything that belongs to one company, and not to JobNimbus or Podium, is in
`src/business/summit-roofing.ts`:

- the company name, the office time zone and the contact for help;
- which job statuses mean won, closed or lost;
- the signed and estimate statuses, and the follow-up rule;
- the [reader field lists, write targets and hidden fields](PERMISSIONS.md#configure-custom-fields)
- the file types open to every profile;
- the work order type, first status, labor product and on-site form;
- the label of the Podium attribute that holds the JobNimbus contact id.

It is a typed constant, validated with Zod when the module loads. An invalid
profile fails the tests and not a running server. Names of workflows, statuses
and task types are not in it: those are read from the account settings, so a
change in JobNimbus needs no release.

To adapt the server to another company: edit that file, run
`pnpm snapshot:update`, then `pnpm check`.

## Demo mode

`--demo` replaces the bottom of the stack and nothing else. The real clients,
sanitizers, drafts and tools run against an in-memory JobNimbus and Podium that
answer at HTTP level:

```mermaid
flowchart LR
  tools["Real tools and clients"] --> fetch["Demo fetch<br/>(allow-listed addresses)"]
  fetch --> jn["In-memory JobNimbus"]
  fetch --> pod["In-memory Podium"]
  other["Any other address"] -. refused .-> fetch
```

Three barriers keep it off the network: the demo's fetch answers only the exact
addresses of the two APIs, the global `fetch` is replaced by one that always
fails, and the credential is a constant that only the demo accepts. The server
refuses to start in demo mode while a real API key is set, and the Worker
ignores the setting. See [DEMO.md](./DEMO.md).

## Trust boundaries

1. **Client to server.** The arguments come from a language model. Every input
   has a strict schema, identifiers are checked against a pattern, and no tool
   accepts a URL, an HTTP method, a field list or a raw filter.
2. **Server to JobNimbus.** The API key goes only to
   `https://app.jobnimbus.com/api1`. Any other host, port, path or scheme is
   refused at startup.
3. **Upstream to server.** Answers are untrusted: they have a size limit, must
   have the expected shape, and pass through a field allow-list. A row that
   does not match the filter that was sent is an error, not a result.
4. **Server to model.** Customer text is labeled as data. Provider errors are
   reduced to fixed summaries, known Podium codes and allowed JobNimbus field
   names. Audit detail uses the same summaries, including for work orders.
5. **Logs.** On stdio, standard output belongs to the protocol and messages go
   to standard error. No log holds a credential, record text or full arguments.
   The audit keeps record IDs, Podium draft IDs and masked recipients: see
   [SECURITY.md](../SECURITY.md#private-data).

## Failure behavior

| Situation | Result |
|---|---|
| A read fails on the network, times out, or gets 429 or 5xx | One retry if the budget of two timeouts allows it |
| A Podium resource returns 401 | A GET attempt can refresh and resend once. A write ends as `failed` even if the error body is lost. |
| A write times out or gets 408, 429, 5xx or an unreadable success body | Reported as unconfirmed and never retried |
| The audit log cannot be written | The write is not sent |
| The usage log cannot be written | The answer is returned anyway |
| A rate limiter is missing or fails | The call goes on |
| `USER_ROLES` is malformed | Nobody has access |
| The duplicate check cannot finish | The create is blocked |

The rule behind the table: what protects a customer's data fails closed, and
what only observes or brakes fails open.
