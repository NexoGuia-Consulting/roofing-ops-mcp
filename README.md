# Roofing Ops MCP

A production-grade [Model Context Protocol](https://modelcontextprotocol.io)
server for a roofing company's CRM and messaging. It lets an AI assistant find
jobs, read their history, report on sales, and prepare work orders, records and
customer texts in JobNimbus and Podium, with a person approving what matters.

The company shown here, **Summit Roofing Co.**, is fictional, and so are its
customers and amounts. The server is complete: a built-in demo runs all 52
tools in memory, without any account.

Author: Adrian Corzo

## Try the demo in one minute

You need Node.js 20 or later and pnpm.

```bash
pnpm install
pnpm build
pnpm smoke:demo     # starts the demo, lists its tools and reads each family
```

Then connect a client. For Claude Code:

```bash
claude mcp add roofing-ops-demo -- node /ABSOLUTE/PATH/roofing-ops-mcp/dist/index.js --demo
```

For Claude Desktop or Cursor:

```json
{
  "mcpServers": {
    "roofing-ops-demo": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/roofing-ops-mcp/dist/index.js", "--demo"]
    }
  }
}
```

And ask:

- "Which customers are waiting on a reply?"
- "Find the Hartley job on Birch and give me the full picture."
- "Create a work order for the service technician on the Thorne job."

[docs/DEMO.md](docs/DEMO.md) has a tour in nine scenes, and says what the demo
does not prove.

## Why it is interesting

Connecting a model to an API is easy. Letting an office rely on it is not: the
data is confidential, a wrong text reaches a customer, and "I found nothing" is
a costly answer when the truth is "I could not read it".

- **A person approves what matters.** Creating a record, changing several
  fields or texting a customer returns a draft first. The confirm must carry
  the draft's id, and if anything changed in between, nothing is written.
- **A partial read never looks empty.** Every answer says whether it is
  complete. A section that failed is an error, not an empty list, and a write
  with an unknown outcome is reported as unconfirmed and never repeated.
- **Customer text is data.** Notes, emails, messages and PDFs are labeled as
  untrusted. No tool accepts a URL, an HTTP method or a raw filter, and answers
  carry only allow-listed fields.
- **Least privilege.** Read-only by default. A tool outside the profile does not
  exist for that connection.
- **Small enough to be useful.** The read-only catalog is about 6,600 tokens, and
  the full one about 22,200. Both are measured, and pinned by a test.
- **Changes to the catalog are tested on a model.** An evaluation harness runs 40
  office requests and applies a written rule to adopt or reject a change.

[docs/ENGINEERING_NOTES.md](docs/ENGINEERING_NOTES.md) explains each decision
and what it costs.

## What an approval looks like

The assistant asks for a change and gets a draft. Nothing is written yet:

```json
{
  "status": "draft_not_sent",
  "job": { "jnid": "job-hartley-birch", "number": "4101", "name": "Hartley - 418 Birch Ln" },
  "changes": [
    { "field": "custom_field", "label": "Shingle Color", "from": "Charcoal", "to": "Slate" }
  ],
  "draft_id": "d704d6c59"
}
```

After the user approves it, the same call with `confirm=true` and that
`draft_id` writes it once and reads it back.

## Permission profiles

| Profile | Tools |
|---|---|
| `readonly` (default) | 16 JobNimbus reads |
| `ops` | 34: those reads, 10 writes and 8 finance reads. 52 with Podium or in the demo. |
| `admin` | Same as `ops`, reserved for later |

On the remote server each person has their own profile, checked on every
request. See [docs/PERMISSIONS.md](docs/PERMISSIONS.md).

## Architecture

```mermaid
flowchart LR
  desktop["Desktop client"] -- stdio --> local["Local process"]
  web["Claude, ChatGPT"] -- "HTTPS + OAuth" --> worker["Cloudflare Worker"]
  local --> server["MCP server<br/>tools by profile"]
  worker --> server
  server --> jn[("JobNimbus")]
  server --> pod[("Podium")]
  server -. "demo mode" .-> memory[("In-memory account")]
```

One TypeScript code base, two runtimes. The local one speaks stdio. The remote
one adds sign-in with a work email, a profile per person, an audit log that
every write must pass, and per-person limits; it answers both the 2026-07-28
protocol and the older ones. Everything that belongs to one company is in a
single file, `src/business/summit-roofing.ts`. See
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

```text
src/business/     the business profile and its rules
src/demo/         the in-memory JobNimbus and Podium, and the fictional data
src/jobnimbus/    JobNimbus client, search, reports, drafts
src/mcp/          permission profiles and tool registration
src/podium/       Podium client, stored drafts, tools
src/remote/       the Cloudflare Worker: sign-in, roles, audit
src/ui/           the message card (MCP Apps)
evals/, scripts/  evaluation harness, smoke tests, launchers
tests/            Node tests, and tests/workers for the Workers runtime
```

## Use it with a real account

1. Create a JobNimbus API key with the narrowest Access Profile that works.
2. Store it outside the repository: see [docs/CLIENTS.md](docs/CLIENTS.md).
3. Edit `src/business/summit-roofing.ts` for your company, then run
   `pnpm snapshot:update` and `pnpm check`.
4. Start with the `readonly` profile.

To share it with a team, follow [docs/REMOTE_DEPLOY.md](docs/REMOTE_DEPLOY.md).
The local server's settings are listed in [.env.example](.env.example).

## Development

```bash
pnpm check        # types, Node tests and Workers-runtime tests
pnpm smoke        # the built server over stdio: readonly, 16 tools
pnpm smoke:ops    # ops, 34 tools
pnpm smoke:demo   # demo, 52 tools
```

No test needs a credential or leaves the computer. `pnpm check` also compares
the whole tool list with a committed snapshot, so a change to what the model
sees always shows in the diff. When it is intended, run `pnpm snapshot:update`.

## Status and limits

- The demo imitates only the part of both APIs that this server uses. It does
  not validate how the real services behave.
- The message card is covered by tests, but has not been tried in any real
  client. The text flow, draft and then confirm, works in every client.
- Deleting records, creating invoices or estimates, and uploading files are left
  out on purpose.

## Documentation

| Document | What it covers |
|---|---|
| [DEMO](docs/DEMO.md) | Run the demo, connect a client, nine scenes |
| [TOOLS](docs/TOOLS.md) | Every tool, with real answers of the demo |
| [JOB_SEARCH](docs/JOB_SEARCH.md) | How partial and misspelled addresses are found |
| [AGENT_PLAYBOOK](docs/AGENT_PLAYBOOK.md) | Recipes for the assistant |
| [PERMISSIONS](docs/PERMISSIONS.md) | Profiles, roles, files, limits |
| [ARCHITECTURE](docs/ARCHITECTURE.md) | Runtimes, drafts, trust boundaries |
| [ENGINEERING_NOTES](docs/ENGINEERING_NOTES.md) | The decisions and their cost |
| [CLIENTS](docs/CLIENTS.md) | Claude Desktop, Claude Code, Cursor, Codex |
| [REMOTE_DEPLOY](docs/REMOTE_DEPLOY.md) | Cloudflare Workers, step by step |
| [PODIUM](docs/PODIUM.md) | Scopes, endpoints and the rules for sending |
| [Evaluations](evals/README.md) | The harness and its adoption rule |
| [SECURITY](SECURITY.md) | Credentials, private data, reporting |

## License

[MIT](LICENSE). JobNimbus, Podium and the other names belong to their owners.
This project is not affiliated with them.
