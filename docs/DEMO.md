# Demo mode

Demo mode runs the whole server against a fictional roofing company, **Summit
Roofing Co.**, kept in memory. It needs no account, no API key and no network.
All 52 tools work, writes included, and a restart brings the first data back.

## Three-minute walkthrough

One command runs a search, a draft and a refused send. There is no MCP
client to connect. No model, account or API key is needed. Setup is not
counted: Node.js 22.14 or later in the 22 line, or 24 or later, and pnpm
10.34.9. Details are in the
[README](../README.md#run-the-example); `./scripts/session.sh` also works.

```bash
pnpm install --frozen-lockfile
pnpm build
```

### 1. Run the workflow

```bash
pnpm --silent demo:walkthrough
```

`--silent` hides pnpm's own lines.

```text
Three-minute walkthrough
Fictional Summit Roofing Co. This script plays the user who approves.
No model runs and no person approves anything here.

1. Find the job
jobnimbus_search_jobs {"query":"hartley birch"}
match_mode: partial_words
returned: 1
job: 4101 Hartley - 418 Birch Ln, Materials Ordered
match_note: No exact match, so active jobs were scanned for every word you searched (start of a
word, case ignored, street abbreviations like Rd/Road normalized). Confirm the right job before
using it.

2. Draft a change, then confirm it
jobnimbus_update_job {"jnid":"job-hartley-birch","custom_fields":{"shingle_color":"Slate"}}
status: draft_not_sent
change: Shingle Color from Charcoal to Slate
draft_id: <draft_id>
jobnimbus_get_job {"jnid":"job-hartley-birch"}
Shingle Color: Charcoal
jobnimbus_update_job
{"jnid":"job-hartley-birch","custom_fields":{"shingle_color":"Slate"},"confirm":true,"draft_id":"<draft_id>"}
status: updated
verified: true

3. A customer who opted out
podium_send_message {"channel_type":"phone","to":"+15555550118","body":"Hi Rosalind, checking in."}
status: not_sent_opted_out
recipient: Rosalind Tate
draft_id: none
```

- The partial search found the job by the start of each word and asks for
  confirmation of the match.
- The draft changed nothing until confirmation repeated the same fields
  and ID.
- The opted-out customer's answer includes a draft that was not saved and
  has no `draft_id`, so there is nothing to confirm.

### 2. The test that explains the refusal

```bash
pnpm exec vitest run tests/demo-tools.test.ts -t "refuses a customer who opted out"
```

It asserts status `not_sent_opted_out` and no `draft_id` for
`+15555550118`.

### 3. A check that could not be completed

Part 3 of the transcript is a customer who did opt out. This check could
not finish. [PR #29](https://github.com/NexoGuia-Consulting/roofing-ops-mcp/pull/29):
before, the opt-out lookup at confirmation read every HTTP 404 as "this
customer has not opted out", including a 404 from token renewal, an unknown
route or an unreadable body, so an approved message could be sent without a
conclusive check. After, only the contact read that itself reports a missing
resource counts as "no Podium record". Every other 404, and any success
status other than 200, refuses the send before the draft is spent. The same
draft can be confirmed later, until it expires.

```bash
pnpm exec vitest run --config vitest.workers.config.ts tests/workers/podium-reservation.test.ts -t "blocks inconclusive opt-out"
```

These 10 tests use a local fake Podium and local D1. A "Missing required
secrets" warning is expected: the test supplies fictional bindings. With
the original lookup restored, all 10 of these tests fail.

### 4. Evaluation evidence

[evals/coverage.md](../evals/coverage.md) holds the coverage table.
[evals/README.md](../evals/README.md#measured-baseline-tier-s) is the
evaluation guide. The tasks name all 49 tools; 41 are required by at
least one task, and the other 8 appear only as accepted alternatives.
`claude-sonnet-5-6` at effort low passed 129 of 129 runs on 2026-12-24
(43 tasks, 3 runs each, revision `17c9845`, Claude Code 2.1.358). Those
tasks are fictional and a stub answered the calls. That is not real-world
accuracy. In 13 of those runs the answer shows a second, conflicting date,
and two of the 13 are wrong passes that the checks did not catch.
Most tasks grade calls, not the answer. The answer checks
match wording with finite patterns and can misjudge a correct or a
wrong answer;
[PR #31](https://github.com/NexoGuia-Consulting/roofing-ops-mcp/pull/31)
lists the known gaps.

See [What the demo does not prove](#what-the-demo-does-not-prove). MCP
clients can use the [nine scenes](#a-tour-in-nine-scenes); scene 4 is the
same job.

## Run it

```bash
pnpm install
pnpm build
node dist/index.js --demo
```

The process prints two lines to standard error and then waits for a client:

```text
roofing-ops-mcp DEMO: fictional Summit Roofing Co. data, no network, writes kept in memory
roofing-ops-mcp started with profile=ops tools=53
```

(53 counts the appointment tool, which is allowed by the profile but not
offered without its Podium scope. Clients see 52.)

`OPS_MCP_DEMO=1 node dist/index.js` does the same. To see that everything works
without a client:

```bash
pnpm smoke:demo
```

`pnpm demo` also starts the demo, from the source, but **only for trying it in a
terminal**. Never give it to a client: pnpm writes its own lines to standard
output, which belongs to the MCP protocol, and the connection breaks.

## Connect a client

Use the absolute path of the built file.

**Claude Desktop** (`claude_desktop_config.json`) and **Cursor**
(`~/.cursor/mcp.json`):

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

**Claude Code**:

```bash
claude mcp add roofing-ops-demo -- node /ABSOLUTE/PATH/roofing-ops-mcp/dist/index.js --demo
```

- If the app cannot find `node`, use the path printed by `which node`. Desktop
  apps do not read your shell's setup.
- The demo refuses to start while `JOBNIMBUS_API_KEY` is set, so that real and
  fictional data can never mix.
- The profile is `ops` by default. Add `"env": { "OPS_MCP_PROFILE": "readonly" }`
  for the 16 read tools only.

**ChatGPT cannot use the demo.** It connects only to remote servers, and the
demo is stdio only.

## A tour in nine scenes

Each prompt has data prepared for it. Ask them in order: scenes 4, 5 and 7 are
about the same job. Dates move with the day the demo starts, so a count may
differ a little from one day to another.

### 1. The crew's week

> What is on Sam's schedule this week?

`jobnimbus_schedule`. Work orders and tasks by day for Sam Okafor, such as a
leak inspection at 131 Willow Bend Dr. No amounts: every profile may see it.

### 2. Customers waiting on a reply

> Which customers are waiting on a reply? Answer Tessa: we can quote the barn
> this week, and ask if Friday morning works.

`podium_unanswered_conversations`, then `podium_get_conversation`, then a draft.
Five people are waiting, and one message to another customer was never
delivered. `lead_signals` shows that Tessa Marlow's Podium contact has no
link to JobNimbus; it does not prove that she is absent from JobNimbus.

The assistant must stop at the draft and read it back. Say yes, and it confirms
with the `draft_id`. Ask it to read the conversation again to see the message
there. It went nowhere else.

### 3. Voicemail

> Who left a voicemail today?

`podium_list_calls`, then `podium_get_call`. Peter Quade has a hole in the roof
of his garage. One voicemail is still being transcribed: its transcript is
`null`, and the assistant should say so and not guess.

### 4. A job from half its name

> Find the Hartley job on Birch and give me the full picture, with the money.

`jobnimbus_search_jobs` finds job 4101 by partial words. "Hartley" alone gives
two jobs. Then `jobnimbus_get_job_context` brings the notes, the pending task,
the files, the custom fields and the signed estimate in one call. Try
"418 Burch Ln" too: the search finds the street and asks for a yes.

### 5. A PDF

> Read the permit on that job. Who issued it?

`jobnimbus_list_job_files`, then `jobnimbus_get_job_file`, which returns the
PDF itself. Then ask for one of the photos: it is refused, with the reason and
the link to the job.

### 6. Sales

> Which estimates need a follow-up? And how are sales by rep this month?

`jobnimbus_estimate_followups` and `jobnimbus_sales_report`. Raymond Kessler's
estimate has waited the longest, and Kessler is also one of the customers of
scene 2. In the first days of a month the sales report is thin: ask for the
last 30 days.

### 7. Moving a job forward

> Move the Hartley job to Job Scheduled and add a task for Sam tomorrow at 8 to
> install the new roof. Then show me what changed in the last hour.

`jobnimbus_update_job_status`, `jobnimbus_create_task` and
`ops_recent_activity`, which lists the move from Materials Ordered to Job
Scheduled. Ask for a status that does not exist to see the valid ones come back.

### 8. A work order, with approval

> Create a work order for the service technician on the Thorne job: find and
> seal the leak around the pipe boot. Tell them to call Megan on arrival.

`jobnimbus_create_work_order` returns a draft with the matched catalog product
and the on-site form. After the yes, it creates it and reads it back
(`verified: true`).

### 9. A connection that cannot write

> Move the Hartley job to Invoiced.

Set `OPS_MCP_PROFILE=readonly` in the client's entry and restart it. The
connection has 16 tools, none of them writes, and the assistant explains that it
cannot make the change.

## Between takes

- **Restart the server to reset the data.** Disconnect and connect it again in
  the client, or restart the client.
- **Restart after midnight.** The dates are anchored to the day the process
  started, in the office time zone.
- Drafts expire after 15 minutes here too, and the same message (location,
  channel, recipient, text, subject, contact name and sender name) cannot be
  sent twice within 15 minutes. See [rules for sending](PODIUM.md#rules-for-sending).

## What the demo does not prove

The demo imitates **only part of the two APIs**: the requests this server makes,
with the answer shapes it expects. It is a way to see the tools work, and a test
bench for the code above the HTTP layer. **It does not validate how the real
JobNimbus or Podium behave.** In particular:

- A filter, parameter or endpoint outside that part gets an HTTP 400, 404 or
  405. This is deliberate: a new kind of request fails loudly in the tests.
- Permissions, rate limits, delays and outages of the real services are not
  imitated.
- Links to records use an `.example` address and do not open.
- Only PDF files have contents. Photos are listed and counted.
- `ops_recent_activity` may leave out something written in the same second.
- **The message card (`podium_preview_message`) has not been tried in any real
  client.** In a client that does not draw it, the tool returns the draft as
  text and `podium_send_message` confirms it, as in scene 2.

Every person, address, phone number and amount is invented. Phone numbers use
the 555-01xx range and emails use reserved example domains.

## How it stays off the network

The fictional account answers at HTTP level, under the real clients, and three
barriers keep the process offline: an allow-list of addresses, a global `fetch`
that always fails, and a credential that only the demo accepts. The remote
server ignores the setting. Details are in
[ARCHITECTURE.md](./ARCHITECTURE.md#demo-mode).

To save every answer of the demo as JSON:

```bash
node scripts/demo-smoke.mjs --dump /tmp/demo-out.json
```
