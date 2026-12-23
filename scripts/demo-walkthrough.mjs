import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

/**
 * Three-minute demo walkthrough: starts the built server in demo mode over
 * stdio, runs a partial job search, a draft-and-confirm update and a refused
 * send, and prints a short transcript. This script plays the user who
 * approves. No model runs and no person approves anything here.
 *
 *   node scripts/demo-walkthrough.mjs
 *
 * Node options given to this script (for example --import) are passed on to
 * the server.
 */

const client = new Client({ name: "roofing-ops-mcp-demo-walkthrough", version: "1.0.0" });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [...process.execArgv, process.env.OPS_MCP_VALIDATION_ENTRY ?? "dist/index.js"],
  cwd: process.cwd(),
  env: { PATH: process.env.PATH ?? "", OPS_MCP_DEMO: "1" },
  stderr: "pipe",
});
let stderr = "";
transport.stderr?.on("data", (chunk) => { stderr += chunk; });

const lines = [];
const say = (line = "") => { lines.push(line); };

function wrap(text, width = 100) {
  const words = String(text).split(" ");
  const out = [];
  let current = "";
  for (const word of words) {
    const next = current ? `${current} ${word}` : word;
    if (next.length > width && current) { out.push(current); current = word; }
    else current = next;
  }
  if (current) out.push(current);
  return out;
}

function showCall(name, args) {
  const shown = { ...args };
  if (shown.draft_id) shown.draft_id = "<draft_id>";
  const json = JSON.stringify(shown);
  if (`${name} ${json}`.length <= 100) say(`${name} ${json}`);
  else { say(name); say(json); }
}

async function call(name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  const text = result.content.find((part) => part.type === "text")?.text ?? "";
  if (result.isError) throw new Error(`${name} ${JSON.stringify(args)} failed: ${text}`);
  return JSON.parse(text);
}

function check(condition, what) {
  if (!condition) throw new Error(`Unexpected demo answer: ${what}`);
}

try {
  await client.connect(transport);
  say("Three-minute walkthrough");
  say("Fictional Summit Roofing Co. This script plays the user who approves.");
  say("No model runs and no person approves anything here.");
  say();

  say("1. Find the job");
  const searchArgs = { query: "hartley birch" };
  const found = await call("jobnimbus_search_jobs", searchArgs);
  check(found.match_mode === "partial_words", "search match_mode is partial_words");
  check(Array.isArray(found.results), "search results is a list");
  check(found.returned === 1 && found.results.length === 1, "search returns one job");
  const job = found.results[0];
  check(job && job.jnid === "job-hartley-birch" && String(job.number) === "4101", "search finds job 4101");
  check(job.name === "Hartley - 418 Birch Ln" && job.status === "Materials Ordered", "search job name and status");
  showCall("jobnimbus_search_jobs", searchArgs);
  say(`match_mode: ${found.match_mode}`);
  say(`returned: ${found.returned}`);
  say(`job: ${job.number} ${job.name}, ${job.status}`);
  if (found.match_note) for (const line of wrap(`match_note: ${found.match_note}`)) say(line);
  say();

  say("2. Draft a change, then confirm it");
  const update = { jnid: "job-hartley-birch", custom_fields: { shingle_color: "Slate" } };
  const draft = await call("jobnimbus_update_job", update);
  check(draft.status === "draft_not_sent", "update draft status is draft_not_sent");
  check(Array.isArray(draft.changes), "draft changes is a list");
  const change = draft.changes[0];
  check(change && change.label === "Shingle Color" && change.from === "Charcoal" && change.to === "Slate", "draft shows Shingle Color Charcoal to Slate");
  check(typeof draft.draft_id === "string" && draft.draft_id.length > 0, "draft has a draft_id");
  showCall("jobnimbus_update_job", update);
  say(`status: ${draft.status}`);
  say(`change: ${change.label} from ${change.from} to ${change.to}`);
  say("draft_id: <draft_id>");

  const readArgs = { jnid: "job-hartley-birch" };
  const current = await call("jobnimbus_get_job", readArgs);
  check(Array.isArray(current.custom_fields), "job custom_fields is a list");
  const color = current.custom_fields.find((field) => field.label === "Shingle Color");
  check(color && color.value === "Charcoal", "job still shows Shingle Color Charcoal after the draft");
  showCall("jobnimbus_get_job", readArgs);
  say(`Shingle Color: ${color.value}`);

  const confirm = { ...update, confirm: true, draft_id: draft.draft_id };
  const saved = await call("jobnimbus_update_job", confirm);
  showCall("jobnimbus_update_job", confirm);
  say(`status: ${saved.status}`);
  say(`verified: ${saved.verified}`);
  check(saved.status === "updated" && saved.verified === true, "confirmed update is updated and verified");
  say();

  say("3. A customer who opted out");
  const message = { channel_type: "phone", to: "+15555550118", body: "Hi Rosalind, checking in." };
  const refused = await call("podium_send_message", message);
  check(refused.status === "not_sent_opted_out", "send status is not_sent_opted_out");
  check(refused.draft && refused.draft.recipient, "opt-out answer has a recipient");
  check(refused.draft.recipient.name === "Rosalind Tate", "recipient is Rosalind Tate");
  check(!Object.hasOwn(refused, "draft_id"), "opt-out answer has no draft_id");
  showCall("podium_send_message", message);
  say(`status: ${refused.status}`);
  say(`recipient: ${refused.draft.recipient.name}`);
  say("draft_id: none");

  process.stdout.write(`${lines.join("\n")}\n`);
} catch (error) {
  process.stderr.write(stderr);
  throw error;
} finally {
  await client.close();
}
