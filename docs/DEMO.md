# Demo mode

Demo mode runs the whole server against a fictional roofing company, **Summit
Roofing Co.**, kept in memory. It needs no account, no API key and no network.
All 52 tools work, writes included, and a restart brings the first data back.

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
delivered. Tessa Marlow is not in JobNimbus yet, which `lead_signals` shows.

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
- Drafts expire after 15 minutes here too, and the same text cannot be sent
  twice within 15 minutes.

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
