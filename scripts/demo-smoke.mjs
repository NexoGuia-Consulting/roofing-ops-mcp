import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { financeReadTools, opsWriteTools, podiumTools, readonlyTools } from "./smoke-tools.mjs";

/**
 * Smoke test of demo mode: starts the built server with OPS_MCP_DEMO=1 and an
 * otherwise empty environment, checks its tool list and runs one read of each
 * tool family.
 *
 *   node scripts/demo-smoke.mjs [--dump <path>]
 *
 * --dump also reads the whole demo account (every job, file, conversation and
 * call), runs the writes a demo shows, and saves every answer as JSON, so the
 * output can be scanned. Node options given to this script (for example
 * --import) are passed on to the server.
 */

const { values: options } = parseArgs({ options: { dump: { type: "string" } } });

const client = new Client({ name: "roofing-ops-mcp-demo-smoke-test", version: "1.0.0" });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [...process.execArgv, process.env.OPS_MCP_VALIDATION_ENTRY ?? "dist/index.js"],
  cwd: process.cwd(),
  env: { PATH: process.env.PATH ?? "", OPS_MCP_DEMO: "1" },
  stderr: "pipe",
});
let stderr = "";
transport.stderr?.on("data", (chunk) => { stderr += chunk; });

const outputs = [];

/** Calls a tool, keeps its whole answer and returns the JSON of its text. */
async function call(name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  outputs.push({ tool: name, arguments: args, result });
  const text = result.content.find((part) => part.type === "text")?.text ?? "";
  if (result.isError) throw new Error(`${name} ${JSON.stringify(args)} failed: ${text}`);
  return JSON.parse(text);
}

function check(condition, what) {
  if (!condition) throw new Error(`Unexpected demo answer: ${what}`);
}

/** One read of each family: [family, tool, arguments, what the answer must have]. */
const READS = [
  ["server", "ops_connection_info", {}, (r) => r.demo === true && r.credential_loaded === false && r.podium.connected === true],
  ["reference", "ops_reference", {}, (r) => r.incomplete === false],
  ["jobs", "jobnimbus_search_jobs", { query: "hartley birch" }, (r) => r.results[0].jnid === "job-hartley-birch"],
  ["job context", "jobnimbus_get_job_context", { jnid: "job-hartley-birch" }, (r) => r.job.status === "Materials Ordered"],
  ["contacts", "jobnimbus_find_contacts", { query: "hartley" }, (r) => r.total_contacts === 1],
  ["notes", "jobnimbus_list_job_notes", { jnid: "job-hartley-birch" }, (r) => r.notes.length > 0],
  ["files", "jobnimbus_get_job_file", { job_jnid: "job-hartley-birch", file_jnid: "file-hartley-permit" }, (_r, whole) => whole.content.some((part) => part.type === "resource")],
  ["tasks", "jobnimbus_find_tasks", {}, (r) => r.total_tasks > 0],
  ["schedule", "jobnimbus_schedule", {}, (r) => r.total_items > 0],
  ["activity", "ops_recent_activity", { hours_back: 72 }, (r) => r.summary.status_changes > 0],
  ["finance", "jobnimbus_get_job_financials", { jnid: "job-feldman-alder" }, (r) => r.summary.balance_due > 0],
  ["reports", "jobnimbus_estimate_followups", {}, (r) => r.results.length > 0],
  ["Podium conversations", "podium_unanswered_conversations", {}, (r) => r.complete === true && r.waiting.length === 5],
  ["Podium calls", "podium_list_calls", {}, (r) => r.results.length > 0],
  ["customer 360", "ops_customer_360", { phone: "+15555550110" }, (r) => r.jobnimbus.contacts[0].jnid === "contact-hartley"],
];

/** The records of a list answer: its array of rows with a JobNimbus id or a Podium uid. */
const rowsOf = (page) => Object.values(page).find((value) => Array.isArray(value) && value.some((row) => row?.jnid || row?.uid)) ?? [];

/** Every page of a list tool that pages with `from` or with a cursor. */
async function pages(name, args = {}) {
  const rows = [];
  let next = {};
  do {
    const page = await call(name, { ...args, ...next });
    rows.push(...rowsOf(page));
    next = page.next_cursor ? { cursor: page.next_cursor } : page.next_from ? { from: page.next_from } : null;
  } while (next);
  return rows;
}

async function readEverything() {
  const jobs = await pages("jobnimbus_jobs_by_status", { created_from: "2000-01-01", include_value: true });
  check(jobs.length === 30, `30 active jobs, not ${jobs.length}`);
  for (const { jnid } of jobs) {
    await call("jobnimbus_get_job", { jnid });
    await call("jobnimbus_get_job_context", { jnid, notes_limit: 10, tasks_limit: 20, include: ["financials", "files", "custom_fields"] });
    await pages("jobnimbus_list_job_notes", { jnid });
    await pages("jobnimbus_list_job_notes", { jnid, type: "emails" });
    await call("jobnimbus_get_job_financials", { jnid });
    for (const file of await pages("jobnimbus_list_job_files", { jnid })) {
      // A refusal (photos, private, large or finance files) is an answer too.
      const result = await client.callTool({ name: "jobnimbus_get_job_file", arguments: { job_jnid: jnid, file_jnid: file.jnid } });
      outputs.push({ tool: "jobnimbus_get_job_file", arguments: { job_jnid: jnid, file_jnid: file.jnid }, result });
    }
  }
  for (const { jnid } of await pages("jobnimbus_find_contacts", { created_from: "2000-01-01" })) await call("jobnimbus_get_contact", { jnid });
  for (const { jnid } of await pages("jobnimbus_find_tasks", { status: "all" })) await call("jobnimbus_get_task", { jnid });
  await pages("jobnimbus_get_users", { include_inactive: true });
  await pages("jobnimbus_list_products", { include_inactive: true });
  for (const kind of ["estimates", "invoices", "payments", "budgets", "material_orders", "work_orders"]) {
    for (const { jnid } of await pages("jobnimbus_list_finance_records", { kind, include_inactive: true })) {
      if (kind !== "payments" && kind !== "budgets") await call("jobnimbus_get_finance_record", { kind, jnid, full_text: true });
    }
  }
  const today = new Date().toISOString().slice(0, 10);
  const yearAgo = new Date(Date.now() - 365 * 86_400_000).toISOString().slice(0, 10);
  const month = today.slice(0, 7);
  await call("jobnimbus_sales_report", { month, list_jobs: "signed" });
  await call("jobnimbus_signed_contracts_report", { month });
  await pages("jobnimbus_invoices_report", { from_date: yearAgo, to_date: today });
  await call("ops_recent_activity", { hours_back: 168, limit: 50 });

  await pages("podium_list_locations");
  await pages("podium_list_users", { include_agents: true });
  for (const contact of await pages("podium_list_contacts", { limit: 50 })) {
    await call("podium_get_contact", { identifier: contact.uid });
    const { phone, email } = Object.fromEntries((contact.channels ?? []).map((channel) => [channel.type, channel.identifier]));
    await call("ops_customer_360", phone ? { phone } : { email });
  }
  for (const { uid } of await pages("podium_list_conversations", { limit: 50 })) await call("podium_get_conversation", { uid, message_limit: 50 });
  for (const { uid } of await pages("podium_list_calls", { limit: 50 })) await call("podium_get_call", { uid });
  await call("podium_unanswered_conversations", { days: 14 });
}

/** The writes a demo shows, each draft confirmed; all of it stays in the server's memory. */
async function writeSome() {
  await call("jobnimbus_create_note", { primary_id: "job-hartley-birch", note: "Smoke test note." });
  await call("jobnimbus_update_job_status", { jnid: "job-hartley-birch", status_name: "Job Scheduled" });
  const task = { title: "Install the new roof", record_type_name: "Appointment", date_start: "2030-01-07T08:00", related_id: "job-hartley-birch", owner_ids: ["user-sam"] };
  await call("jobnimbus_create_task", task);
  const confirmed = async (tool, args) => {
    const draft = await call(tool, args);
    return call(tool, { ...args, confirm: true, draft_id: draft.draft_id });
  };
  const contact = await confirmed("jobnimbus_create_contact", { first_name: "Nora", last_name: "Whitcomb", mobile_phone: "555-555-0139", source_name: "Referral" });
  await confirmed("jobnimbus_create_job", { contact_id: contact.contact.jnid, workflow: "Retail", address_line1: "7 Juniper Way", city: "Maple Hollow", state_text: "OH", zip: "00100" });
  await confirmed("jobnimbus_update_job", { jnid: "job-hartley-birch", custom_fields: { shingle_color: "Slate" } });
  const draft = await call("podium_send_message", { channel_type: "phone", to: "+15555550111", body: "Hi Marcus, I can walk you through the estimate this afternoon. Is 3 PM good?" });
  await call("podium_send_message", { confirm: true, draft_id: draft.draft_id });
}

try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  const expected = [...readonlyTools, ...opsWriteTools, ...financeReadTools, ...podiumTools].sort();
  const actual = tools.map((tool) => tool.name).sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`Unexpected MCP tools in demo mode: ${actual.join(", ")}`);
  const instructions = client.getInstructions() ?? "";
  check(instructions.startsWith("DEMO MODE:"), "the instructions start with the demo notice");

  for (const [family, tool, args, expectation] of READS) {
    const answer = await call(tool, args);
    check(expectation(answer, outputs.at(-1).result), `${family}: ${tool} ${JSON.stringify(args)}`);
  }
  if (options.dump) {
    await readEverything();
    await writeSome();
    writeFileSync(options.dump, `${JSON.stringify({ instructions, stderr, tools, outputs }, null, 1)}\n`);
  }
  process.stdout.write(`Demo smoke test passed: tools=${actual.length} calls=${outputs.length}${options.dump ? ` dump=${options.dump}` : ""}\n`);
} catch (error) {
  process.stderr.write(stderr);
  throw error;
} finally {
  await client.close();
}
