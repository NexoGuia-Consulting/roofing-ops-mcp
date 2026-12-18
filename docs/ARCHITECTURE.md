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

Writes that create a record or reach a customer take two calls, so a person can
read the exact change before it happens.

```mermaid
sequenceDiagram
  participant User
  participant Assistant
  participant Server
  participant API as Upstream API
  Assistant->>Server: tool(fields)
  Server->>API: read the record, duplicates, settings
  Server-->>Assistant: draft + draft_id (nothing written)
  Assistant->>User: shows the draft
  User->>Assistant: approves it
  Assistant->>Server: tool(fields, confirm, draft_id)
  Server->>API: read again
  alt something changed
    Server-->>Assistant: blocked_changed_since_draft + new draft
  else same as approved
    Server->>API: one write, never retried
    Server-->>Assistant: result, verified by reading back where possible
  end
```

- **JobNimbus drafts are stateless.** The `draft_id` is a fingerprint of the
  request body and of what was read to build it. Nothing to store, nothing to
  expire, and any change in between gives a different fingerprint.
- **Podium drafts are stored.** A text cannot be recalled, so its draft is kept
  encrypted, belongs to one person, expires in 15 minutes and is spent in one
  atomic update. Two confirms of the same draft send once.

A `draft_id` proves that the text did not change. It does not prove that a
person approved it: that depends on the client and the assistant. This is why
the tools that cannot be undone are annotated as destructive, which lets a
client ask before each call.

## Business profile

Everything that belongs to one company, and not to JobNimbus or Podium, is in
`src/business/summit-roofing.ts`:

- the company name, the office time zone and the contact for help;
- which job statuses mean won, closed or lost;
- the signed and estimate statuses, and the follow-up rule;
- the custom fields that may be written, and any that must stay hidden;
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
   reduced to fixed sentences. The one quote, a short JobNimbus message about a
   rejected work order, is marked as unverified provider text.
5. **Logs.** On stdio, standard output belongs to the protocol and messages go
   to standard error. No log holds a credential, an argument or record text.

## Failure behavior

| Situation | Result |
|---|---|
| A read fails on the network, times out, or gets 429 or 5xx | Sent once more, within two timeouts |
| A write times out or gets 408, 429, 5xx or an unreadable answer | Reported as unconfirmed; never retried |
| The audit log cannot be written | The write is not sent |
| The usage log cannot be written | The answer is returned anyway |
| A rate limiter is missing or fails | The call goes on |
| `USER_ROLES` is malformed | Nobody has access |
| The duplicate check cannot finish | The create is blocked |

The rule behind the table: what protects a customer's data fails closed, and
what only observes or brakes fails open.
