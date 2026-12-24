# Roofing Ops MCP

> What's the status of the Hartley job on Birch?

**Job 4101 — Materials Ordered.** At the fictional **Summit Roofing Co.**,
the office can find that answer with a last name and part of a street name.

This TypeScript [Model Context Protocol](https://github.com/modelcontextprotocol/modelcontextprotocol)
server connects assistants to JobNimbus and Podium. The demo simulates
both services in memory. Two reads answer the question.

| Tool | Input | Demo result |
| --- | --- | --- |
| `jobnimbus_search_jobs` | `{"query":"hartley birch"}` | One match with `jnid` set to `job-hartley-birch` |
| `jobnimbus_get_job_context` | `{"jnid":"job-hartley-birch"}` | Job `4101` has status `Materials Ordered` |

## Run the example

Run these commands from the repository root with Node.js 22.14 or later in
the 22 line, or 24 or later, and pnpm 10.34.9 (pinned in `package.json`).
No account, API key or model is needed.

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm smoke:demo
```

In Codex Cloud or another Bash environment with Node.js, run
`./scripts/session.sh build` and `./scripts/session.sh smoke:demo` instead.
The wrapper selects the pinned pnpm even in a fresh shell. It reuses
installed dependencies and restores missing packages from the pnpm store.
A cold cache needs registry access. Use `./scripts/session.sh check` for
the full test suite.

`./scripts/session.sh` works without Corepack. To run `pnpm` directly without
Corepack (Node.js 26 has none), run `npm install -g pnpm@10.34.9`.

The [smoke script](scripts/demo-smoke.mjs) checks the search match and status
as part of 15 reads. It prints a summary only.

```text
Demo smoke test passed: tools=52 calls=15
```

The script makes fixed calls against simulated HTTP responses.
[Live permissions, rate limits and outages](docs/DEMO.md#what-the-demo-does-not-prove)
are outside the demo. To ask the question yourself,
[connect an MCP client](docs/DEMO.md#connect-a-client) and try the
[nine office scenarios](docs/DEMO.md#a-tour-in-nine-scenes).

For a short tour, follow the
[three-minute walkthrough](docs/DEMO.md#three-minute-walkthrough): one
command, a refused send, and the test that explains it.
[PR #29](https://github.com/NexoGuia-Consulting/roofing-ops-mcp/pull/29)
is the before-and-after example. Before, any 404 from the opt-out lookup
counted as "not opted out", so an approved message could be sent without a
real check. Now an inconclusive lookup blocks the send.
[evals/coverage.md](evals/coverage.md) and [evals/README.md](evals/README.md)
describe offline grading of sample traces. `claude-sonnet-5-6` at effort
low passed 129 of 129 runs on 2026-12-24 (revision `17c9845`, Claude Code
2.1.358). 38 of the 43 tasks did not check the answer in that run (37 today),
and a second, conflicting date shows in the answers of 13 of the passing runs. Two of
those are wrong passes that the checks did not catch.
The tasks are fictional and a stub answered the calls; that is not
real-world accuracy. See the
[measured baseline](evals/README.md#measured-baseline-tier-s).

## Who approves a change?

Suppose the office wants to change the shingle color on that job from
Charcoal to Slate. In the [demo test](tests/demo-tools.test.ts),
`jobnimbus_update_job` returns the proposed change and a `draft_id`.

1. **The host** must show the change to the user and wait for approval
   before repeating the call with the same fields, `confirm=true` and the ID.
2. **The server** reads the job again, checks the proposed change and
   atomically consumes the single-use ID before sending a write. The ID
   expires after 15 minutes. Two simultaneous confirmations of that ID
   can send at most one write. The host still handles human approval.

Some tools, including `jobnimbus_create_note`, write directly. Choose a
read-only profile for lookups. See the [draft flow](docs/ARCHITECTURE.md#draft-and-confirm)
and [engineering trade-offs](docs/ENGINEERING_NOTES.md#draft-then-confirm).

## What the offline grader checks

The [Tier S coverage table](evals/coverage.md) maps 43 fictional tasks to
the 49 tools available to the model. Three of the 52 tools listed by the
demo are reserved for the message card. The tasks name all 49 tools; 41
are required by at least one task, and the other 8 appear only as accepted
alternatives. One model's results on those tasks are in the
[measured baseline](evals/README.md#measured-baseline-tier-s).

Here is the prompt from [task s29](evals/tasks-selection.json).

> Who has texted us in the last week and still hasn't heard back? I'll answer them in the Podium app myself.

The [offline test](tests/evals-selection.test.ts) grades two sample traces.

- **Pass** when the assistant calls only `podium_unanswered_conversations`.
- **Fail** if it also calls `podium_preview_message`. Even preparing a reply
  goes beyond the user's request.

The [grader](scripts/evals/grade.mjs) checks call order, argument conditions
where specified and which extra calls are allowed. See the
[evaluation guide](evals/README.md) for the fixtures and comparison rules.

## Permission profiles

| Profile | Tools |
|---|---|
| `readonly` (default) | 16 read tools |
| `ops` | 34 tools including 10 writes and 8 finance reads. The demo adds 18 Podium and cross-system tools. |
| `admin` | Same as `ops`, reserved for later |

The demo defaults to `ops`. The remote server checks each user's profile
on every request. Podium tool availability also depends on scopes.
See [permissions](docs/PERMISSIONS.md).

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
one adds email sign-in, a profile per person, an audit log for writes and
per-person limits. It supports the 2026-07-28 protocol and earlier versions.
The business profile lives in `src/business/summit-roofing.ts`. See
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
pnpm check         # types, Node tests and Workers-runtime tests
pnpm smoke         # the built server over stdio: readonly, 16 tools
pnpm smoke:ops     # ops, 34 tools
pnpm smoke:demo    # demo, 52 tools
pnpm smoke:worker  # remote Worker starts; / is 200 and /mcp without a token is 401
```

These checks run offline with fictional data. `pnpm check` compares the tool
list with a committed snapshot. For an intentional catalog change, run
`pnpm snapshot:update` and review the diff.

Before merging, run `./scripts/session.sh verify` and
`./scripts/session.sh security:check`. The second command contacts the npm
registry. The [dependency policy](SECURITY.md#dependency-audits) blocks
High and Critical findings in production and development, including
transitive dependencies. Use `pnpm security:prod` for a production-only view.

## Status and limits

- **Simulated services only.** The tests, the demo and the evaluations use
  fictional data and simulated JobNimbus and Podium answers. Nothing in this
  repository shows how the server behaves with a real account. Before relying on
  an answer, compare it with JobNimbus: ordinary reads with the `readonly`
  profile, the finance reports with `ops`, which can also write.
- **Checked locally, not in the cloud.** The remote server runs in the local
  Workers runtime in tests and in `pnpm smoke:worker`. No result here comes from
  a real Cloudflare deployment.
- **Capped reads.** Large accounts can pass a report's page limit. The answer
  then says `complete: false` and why; its counts are a lower bound.
- **Duplicate checks help, they do not guarantee.** A new job with the name of an
  existing one but no address gets no warning.
- `jobnimbus_update_note` can change a private note when given its id
  ([details](docs/PERMISSIONS.md)).
- The message card is covered by tests, but has not been tried in any real
  client. Clients without card support can use the text draft and confirmation
  flow described in the [demo](docs/DEMO.md#2-customers-waiting-on-a-reply).
- Deleting records, creating invoices or estimates, and uploading files are left
  out on purpose.

## Documentation

| Document | What it covers |
|---|---|
| [DEMO](docs/DEMO.md) | Three-minute walkthrough, run the demo, connect a client, nine scenes |
| [TOOLS](docs/TOOLS.md) | Tool reference with fictional demo responses |
| [JOB_SEARCH](docs/JOB_SEARCH.md) | How partial and misspelled addresses are found |
| [AGENT_PLAYBOOK](docs/AGENT_PLAYBOOK.md) | Recipes for the assistant |
| [PERMISSIONS](docs/PERMISSIONS.md) | Profiles, roles, files, limits |
| [ARCHITECTURE](docs/ARCHITECTURE.md) | Runtimes, drafts, trust boundaries |
| [ENGINEERING_NOTES](docs/ENGINEERING_NOTES.md) | The decisions and their cost |
| [CLIENTS](docs/CLIENTS.md) | Claude Desktop, Claude Code, Cursor, Codex |
| [REMOTE_DEPLOY](docs/REMOTE_DEPLOY.md) | Cloudflare Workers, step by step |
| [PODIUM](docs/PODIUM.md) | Scopes, endpoints and the rules for sending |
| [Evaluations](evals/README.md) | The harness and its adoption rule |
| [CONTRIBUTING](CONTRIBUTING.md) | Setup, checks, fictional data and what a PR needs |
| [SECURITY](SECURITY.md) | Credentials, private data, reporting |

## License

Written by Adrian Corzo

[MIT](LICENSE). JobNimbus, Podium and the other names belong to their owners.
This project is not affiliated with them.
