import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enterDemoMode } from "../src/demo/index.js";
import { podiumUid } from "../src/demo/podium.js";
import { financeReadTools, opsWriteTools, podiumTools, readonlyTools } from "../scripts/smoke-tools.mjs";
import { DEMO_START, notPlainEnglish, startDemo, type DemoServer, type Json } from "./support/demo-server.js";

/**
 * The whole demo through MCP: the real server and clients over the fictional
 * account, one block per tool family and per scene of the demo script.
 * Wednesday 2026-12-16, 10:30 in the office.
 */

let demo: DemoServer;
let leave: () => void;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: DEMO_START });
  leave = enterDemoMode();
  demo = await startDemo();
});

afterEach(async () => {
  await demo.close();
  leave();
  vi.useRealTimers();
});

const wait = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);
const names = (rows: Json[], key = "name") => rows.map((row) => row[key]);

/** Draft, then confirm with the draft's id. */
async function confirmed(tool: string, args: Json): Promise<{ draft: Json; result: Json }> {
  const draft = await demo.call(tool, args);
  expect(draft.status).toMatch(/^draft/);
  return { draft, result: await demo.call(tool, { ...args, confirm: true, draft_id: draft.draft_id }) };
}

describe("demo server", () => {
  it.each(["jobnimbus_get_job", "jobnimbus_get_job_context"])("readonly %s keeps Subdivision without the lockbox code", async (name) => {
    const reader = await startDemo({ OPS_MCP_PROFILE: "readonly" });
    try {
      const args = { jnid: "job-hartley-birch", ...(name.endsWith("_context") ? { include: ["custom_fields"] } : {}) };
      const result = await reader.client.callTool({ name, arguments: args });
      expect(result.isError).not.toBe(true);
      const output = JSON.stringify(result);
      expect(output).toContain("Stonegate");
      const body = JSON.parse((result.content as { text: string }[])[0]!.text);
      const fields = name.endsWith("_context") ? body.custom_fields.data.job : body.custom_fields;
      expect(fields).toContainEqual({ label: "Subdivision", type: "string", value: "Stonegate" });
      expect(output).not.toMatch(/Access Code|cf_string_22|Lockbox 1207/);
    } finally { await reader.close(); }
  });

  it.each(["ops", "admin"])("narrows %s reads and prevents previews when update_job is removed", async (profile) => {
    const reader = await startDemo({ OPS_MCP_PROFILE: profile, OPS_MCP_ALLOWED_TOOLS: "jobnimbus_get_job" });
    try {
      const args = { jnid: "job-hartley-birch" };
      const list = await reader.client.listTools();
      expect(list.tools.map((tool) => tool.name)).toEqual(["jobnimbus_get_job"]);
      expect(JSON.stringify(list)).not.toContain("Access Code");
      const answer = await reader.call("jobnimbus_get_job", args);
      expect(answer.custom_fields).toContainEqual({ label: "Subdivision", type: "string", value: "Stonegate" });
      expect(JSON.stringify(answer)).not.toMatch(/Access Code|Lockbox 1207|Financing/);
      await expect(reader.client.callTool({ name: "jobnimbus_update_job", arguments: { ...args, custom_fields: { access_code: "New" } } }))
        .rejects.toMatchObject({ code: -32602 });
    } finally { await reader.close(); }
  });

  it("keeps unrelated custom values out of draft, changed draft, confirmation and unchanged results", async () => {
    const args = { jnid: "job-hartley-birch", custom_fields: { shingle_color: "Slate" } };
    const draft = await demo.call("jobnimbus_update_job", args);
    const changed = await demo.call("jobnimbus_update_job", { ...args, custom_fields: { shingle_color: "Gray" }, confirm: true, draft_id: draft.draft_id });
    const saved = await demo.call("jobnimbus_update_job", { ...args, confirm: true, draft_id: draft.draft_id });
    const same = await demo.call("jobnimbus_update_job", args);
    const results = [draft, changed, saved, same];
    expect(results.map((r) => r.status)).toEqual(["draft_not_sent", "blocked_changed_since_draft", "updated", "unchanged"]);
    expect(saved.verified).toBe(true);
    expect(JSON.stringify(results)).not.toMatch(/Access Code|cf_string_22|Lockbox 1207/);
  });

  it("lists the 52 tools of the ops profile with Podium", async () => {
    const { tools } = await demo.client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([...readonlyTools, ...opsWriteTools, ...financeReadTools, ...podiumTools].sort());
    expect(tools).toHaveLength(52);
  });

  it("says it is a demo in its instructions and in ops_connection_info", async () => {
    expect(demo.client.getInstructions()).toMatch(/^DEMO MODE: all data is fictional \(Summit Roofing Co\., Maple Hollow, OH\)\./);
    expect(await demo.call("ops_connection_info")).toMatchObject({
      demo: true, upstream: "demo (in-memory, no network)", credential_loaded: false, mode: "profile:ops", transport: "stdio",
      podium: { configured: true, connected: true, connected_by: "demo@summit-roofing.example" },
    });
  });

  it("with the readonly profile has the 16 read tools, no Podium, and says it cannot write", async () => {
    const readonly = await startDemo({ OPS_MCP_PROFILE: "readonly" });
    try {
      const { tools } = await readonly.client.listTools();
      expect(tools.map((tool) => tool.name).sort()).toEqual([...readonlyTools].sort());
      expect(readonly.client.getInstructions()).toMatch(/^DEMO MODE: .*This profile cannot write/);
      expect((await readonly.call("ops_connection_info")).permissions.writes_enabled).toBe(false);
    } finally {
      await readonly.close();
    }
  });

  it("starts again from the same data", async () => {
    await demo.call("jobnimbus_update_job_status", { jnid: "job-hartley-birch", status_name: "Job Scheduled" });
    const again = await startDemo();
    try {
      expect((await again.call("jobnimbus_get_job", { jnid: "job-hartley-birch" })).status_name).toBe("Materials Ordered");
    } finally {
      await again.close();
    }
  });
});

describe("demo reads", () => {
  it("reference: workflows, task types and rules, complete", async () => {
    const reference = await demo.call("ops_reference");
    expect(reference).toMatchObject({ complete: true, incomplete: false, warnings: [] });
    expect(names(reference.job_workflows)).toEqual(expect.arrayContaining(["Retail", "Insurance", "Service", "Service Plan"]));
  });

  it("scene: find the Hartley job on Birch, then read everything about it", async () => {
    const found = await demo.call("jobnimbus_search_jobs", { query: "hartley birch" });
    expect(names(found.results, "jnid")).toEqual(["job-hartley-birch"]);
    const context = await demo.call("jobnimbus_get_job_context", { jnid: "job-hartley-birch", include: ["financials", "files", "custom_fields"] });
    expect(context.job).toMatchObject({ number: "4101", status: "Materials Ordered", app_url: "https://app.jobnimbus.example/job/job-hartley-birch/overview" });
    expect(context.client.data).toMatchObject({ name: "Ellen Hartley", app_url: "https://app.jobnimbus.example/contact/contact-hartley" });
    const text = JSON.stringify(context);
    expect(text).toContain("Charcoal");
    expect(text).toContain("Building Permit BP-26-0418.pdf");
    expect(text).not.toContain("app.jobnimbus.com");
    expect((await demo.call("jobnimbus_list_job_notes", { jnid: "job-hartley-birch" })).total_notes).toBe(8);
    expect((await demo.call("jobnimbus_list_job_notes", { jnid: "job-hartley-birch", type: "emails" })).returned).toBeGreaterThan(0);
  });

  it("scene: read the permit PDF; a private file, a photo and a large file are refused", async () => {
    const permit = await demo.ask("jobnimbus_get_job_file", { job_jnid: "job-hartley-birch", file_jnid: "file-hartley-permit" });
    expect(permit.isError).toBe(false);
    const resource = permit.content.find((part) => part.type === "resource")!.resource;
    expect(resource.mimeType).toBe("application/pdf");
    const pdf = Buffer.from(resource.blob, "base64").toString("latin1");
    expect(pdf).toMatch(/^%PDF-/);
    expect(pdf).toContain("BP-26-0418");
    expect(notPlainEnglish(pdf.replace(/^%[^\n]*\n%[^\n]*\n/, ""))).toBeNull();
    for (const [job_jnid, file_jnid] of [["job-ortiz-buckeye", "file-ortiz-claim"], ["job-hartley-birch", "file-hartley-photo-1"], ["job-brennan-fox-run", "file-brennan-permit-packet"]]) {
      const refused = await demo.ask("jobnimbus_get_job_file", { job_jnid, file_jnid });
      expect(refused.content.some((part) => part.type === "resource"), file_jnid).toBe(false);
      expect(refused.isError, `${file_jnid}: ${refused.text}`).toBe(true);
    }
    const listed = await demo.call("jobnimbus_list_job_files", { jnid: "job-hartley-birch" });
    expect(JSON.stringify(listed)).toContain("file-hartley-contract");
  });

  it("jobs by status, contacts and users", async () => {
    const retail = await demo.call("jobnimbus_jobs_by_status", { workflow: "Retail", statuses: ["Estimate Sent"], include_value: true });
    expect(names(retail.jobs, "jnid").sort()).toEqual(["job-natarajan-hickory", "job-pruitt-sycamore", "job-webb-aspen"]);
    const ferris = await demo.call("jobnimbus_find_contacts", { query: "Ferris Property Group" });
    expect(names(ferris.contacts, "jnid")).toEqual(["contact-ferris"]);
    expect(await demo.call("jobnimbus_get_contact", { jnid: "contact-ferris" })).toMatchObject({ jnid: "contact-ferris" });
    expect((await demo.call("jobnimbus_get_users", { query: "sam" })).returned).toBe(1);
  });

  it("scene: the crew schedule of the week, for everyone and for one person", async () => {
    const week = await demo.call("jobnimbus_schedule");
    expect(week).toMatchObject({ today: "2026-12-16", complete: true });
    expect(week.sections.work_orders.total).toBeGreaterThanOrEqual(3);
    const sam = await demo.call("jobnimbus_schedule", { crew: "Sam" });
    expect(sam.crew_matched).toMatchObject([{ id: "user-sam", name: "Sam Okafor" }]);
    expect(sam.total_items).toBeGreaterThan(0);
    expect(sam.total_items).toBeLessThan(week.total_items);
  });

  it("tasks: pending, overdue and one record", async () => {
    const tasks = await demo.call("jobnimbus_find_tasks", { overdue_only: true });
    expect(tasks).toMatchObject({ complete: true, total_tasks: 5, overdue_tasks: 5 });
    expect(await demo.call("jobnimbus_get_task", { jnid: "task-007" })).toMatchObject({ jnid: "task-007", title: "Leak inspection" });
  });

  it("scene: which estimates need a follow-up, and sales by rep this month", async () => {
    const followups = await demo.call("jobnimbus_estimate_followups");
    expect(followups.complete).toBe(true);
    expect(names(followups.results, "jnid")).toEqual(expect.arrayContaining(["job-kessler-millstone", "job-webb-aspen"]));
    const report = await demo.call("jobnimbus_sales_report", { month: "2026-12" });
    expect(JSON.stringify(report)).toContain("Jordan Rivera");
    const signed = await demo.call("jobnimbus_signed_contracts_report", { month: "2026-12" });
    expect(JSON.stringify(signed)).toContain("job-ashford-chestnut");
  });

  it("finance: a job's money, the lists and the invoices with a balance", async () => {
    const money = await demo.call("jobnimbus_get_job_financials", { jnid: "job-feldman-alder" });
    expect(money.summary).toMatchObject({ invoiced_total: 9558.84, payments_received: 5000, balance_due: 4558.84 });
    for (const kind of ["estimates", "invoices", "payments", "budgets", "material_orders", "work_orders"]) {
      expect((await demo.call("jobnimbus_list_finance_records", { kind })).returned, kind).toBeGreaterThan(0);
    }
    expect(JSON.stringify(await demo.call("jobnimbus_get_finance_record", { kind: "invoices", jnid: "invoice-feldman-alder" }))).toContain("4108-1");
    expect((await demo.call("jobnimbus_list_products", { query: "ridge" })).returned).toBeGreaterThan(0);
    const due = await demo.call("jobnimbus_invoices_report", { from_date: "2026-11-01", to_date: "2026-12-16", only_with_balance: true });
    expect(JSON.stringify(due)).toContain("job-feldman-alder");
  });
});

describe("demo JobNimbus writes", () => {
  it("creates a contact, a job for them and a work order, each from a confirmed draft, and reads them back", async () => {
    const contact = await confirmed("jobnimbus_create_contact", { first_name: "Nora", last_name: "Whitcomb", mobile_phone: "555-555-0139", source_name: "Referral" });
    expect(contact.draft).toMatchObject({ status: "draft_not_created", possible_duplicates: [], duplicate_check_complete: true });
    expect(contact.result).toMatchObject({ status: "created", warnings: [], contact: { jnid: "contact-new-1", display_name: "Nora Whitcomb" } });

    const job = await confirmed("jobnimbus_create_job", { contact_id: "contact-new-1", workflow: "Retail", address_line1: "7 Juniper Way", city: "Maple Hollow", state_text: "OH", zip: "00100", sales_rep_id: "user-riley" });
    expect(job.result).toMatchObject({ status: "created", warnings: [], job: { jnid: "job-new-1", number: "4133", status_name: "Lead" } });
    // Search finds it at once: the demo drops the shared job index after a write.
    expect(names((await demo.call("jobnimbus_search_jobs", { query: "juniper" })).results, "jnid")).toEqual(["job-new-1"]);

    const order = await confirmed("jobnimbus_create_work_order", {
      job_id: "job-albright-larkspur", kind: "service_technician", note: "Key under the planter by the side door.",
      items: [{ name: "Pipe boot", description: "Replace the cracked pipe boot and test with water" }],
    });
    expect(order.result).toMatchObject({ verified: true, warnings: [] });
    expect((await demo.call("jobnimbus_list_finance_records", { kind: "work_orders", job_id: "job-albright-larkspur" })).returned).toBe(2);
  });

  it("finds the existing contact before creating a second one", async () => {
    const draft = await demo.call("jobnimbus_create_contact", { first_name: "Ellen", last_name: "Hartley", mobile_phone: "555-555-0110" });
    expect(names(draft.possible_duplicates, "jnid")).toEqual(["contact-hartley"]);
  });

  it("lists the job at 5 Fox Run Rd when the draft writes the street as Road", async () => {
    const draft = await demo.call("jobnimbus_create_job", {
      contact_id: "contact-brennan", workflow: "Retail", name: "Second roof",
      address_line1: "5 Fox Run Road", city: "Maple Hollow", state_text: "OH", zip: "00110",
    });
    expect(draft.possible_duplicates).toEqual([expect.objectContaining({ jnid: "job-brennan-fox-run" })]);
    expect(draft.duplicate_check_complete).toBe(true);
  });

  it("scene: move the job to Job Scheduled, add the install for Sam tomorrow at 8, and see it in recent activity", async () => {
    expect(await demo.call("jobnimbus_update_job_status", { jnid: "job-hartley-birch", status_name: "job scheduled" }))
      .toMatchObject({ previous_status: "Materials Ordered", new_status: "Job Scheduled" });
    const task = await demo.call("jobnimbus_create_task", {
      title: "Install the new roof", record_type_name: "Appointment", date_start: "2026-12-17T08:00", related_id: "job-hartley-birch", owner_ids: ["user-sam"],
    });
    expect(JSON.stringify(task)).toContain("2026-12-17 08:00 EST");
    await demo.call("jobnimbus_create_note", { primary_id: "job-hartley-birch", note: "Install booked for tomorrow at 8." });
    wait(5);
    const activity = await demo.call("ops_recent_activity", { hours_back: 1 });
    expect(activity.complete).toBe(true);
    expect(activity.sections.status_changes.items[0]).toMatchObject({ job: expect.anything() });
    expect(JSON.stringify(activity.sections.status_changes.items[0])).toMatch(/Hartley - 418 Birch Ln.*Job Scheduled/);
    expect(JSON.stringify(activity.sections.new_notes.items[0])).toContain("Install booked for tomorrow at 8.");
    expect(JSON.stringify(await demo.call("jobnimbus_schedule", { crew: "Sam", to_date: "2026-12-17" }))).toContain("Install the new roof");
  });

  it("updates a job's custom field, a task and a note, and deactivates a task", async () => {
    const { draft, result } = await confirmed("jobnimbus_update_job", { jnid: "job-hartley-birch", custom_fields: { shingle_color: "Slate" } });
    expect(draft.changes).toEqual([{ field: "custom_field", label: "Shingle Color", from: "Charcoal", to: "Slate" }]);
    expect(result).toMatchObject({ status: "updated", verified: true });
    await demo.call("jobnimbus_update_task", { jnid: "task-007", is_completed: true });
    expect(await demo.call("jobnimbus_get_task", { jnid: "task-007" })).toMatchObject({ is_completed: true });
    await demo.call("jobnimbus_deactivate_task", { jnid: "task-001" });
    expect(await demo.call("jobnimbus_get_task", { jnid: "task-001" })).toMatchObject({ is_active: false });
    const note = await demo.call("jobnimbus_create_note", { primary_id: "job-webb-aspen", note: "First version." });
    const jnid = JSON.stringify(note).match(/activity-new-\d+/)![0];
    await demo.call("jobnimbus_update_note", { jnid, note: "Second version." });
    expect((await demo.call("jobnimbus_list_job_notes", { jnid: "job-webb-aspen" })).notes[0].note).toBe("Second version.");
  });

  it("refuses a status of another workflow and sends nothing", async () => {
    const refused = await demo.ask("jobnimbus_update_job_status", { jnid: "job-hartley-birch", status_name: "Plan Renewed" });
    expect(refused.isError).toBe(true);
    expect((await demo.call("jobnimbus_get_job", { jnid: "job-hartley-birch" })).status_name).toBe("Materials Ordered");
  });
});

describe("demo Podium", () => {
  const WEBB = podiumUid("conversation", 3);
  const TEXT = "Hi Marcus, this is Jordan. I can go over the price with you today at 3 PM. Does that work?";
  const toWebb = { conversation_uid: WEBB, body: TEXT, sender_name: "Jordan Rivera" };

  it("lists locations, users, contacts and conversations", async () => {
    expect(names((await demo.call("podium_list_locations")).results)).toEqual(["Summit Roofing - Maple Hollow", "Summit Roofing - Storm Line"]);
    expect((await demo.call("podium_list_users", { include_agents: true, limit: 50 })).count).toBe(7);
    expect((await demo.call("podium_list_contacts", { limit: 50 })).count).toBe(25);
    expect((await demo.call("podium_list_conversations", { limit: 50 })).count).toBe(16);
    expect(await demo.call("podium_get_contact", { identifier: "(555) 555-0111" })).toMatchObject({ contact: { name: "Marcus Webb" } });
  });

  it("scene: who is waiting on a reply, with the JobNimbus contact behind the conversation", async () => {
    const waiting = await demo.call("podium_unanswered_conversations");
    expect(waiting).toMatchObject({ complete: true, counts: { waiting: 5, delivery_failed: 1, could_not_check: 0 } });
    expect(names(waiting.waiting, "contact_name")).toEqual(["Raymond Kessler", "Tessa Marlow", "Marcus Webb", "Graham Pruitt", "Simone Laurent"]);
    const conversation = await demo.call("podium_get_conversation", { uid: WEBB });
    expect(conversation.lead_signals).toMatchObject({ status: "ok", jobnimbus_contact: { status: "linked", jnid: "contact-webb", app_url: "https://app.jobnimbus.example/contact/contact-webb" } });
    // Someone who exists only in Podium has no link.
    const marlow = await demo.call("podium_get_conversation", { uid: waiting.waiting[1].conversation_uid });
    expect(marlow.lead_signals.jobnimbus_contact.status).not.toBe("linked");
  });

  it("scene: draft a reply, send it once the user approves, and read it back as outbound", async () => {
    const draft = await demo.call("podium_send_message", toWebb);
    expect(draft).toMatchObject({ status: "draft_not_sent", draft: { body: TEXT, recipient: { name: "Marcus Webb" } } });
    expect((await demo.call("podium_unanswered_conversations")).counts.waiting).toBe(5);
    wait(20);
    const sent = await demo.call("podium_send_message", { confirm: true, draft_id: draft.draft_id });
    expect(sent.status).toBe("sent_to_podium");
    const { messages } = await demo.call("podium_get_conversation", { uid: WEBB, message_limit: 1 });
    expect(messages.results[0]).toMatchObject({ uid: sent.message_uid, body: TEXT, items: [{ source_type: "outbound", delivery_status: "delivered" }] });
    const after = await demo.call("podium_unanswered_conversations");
    expect(names(after.waiting, "contact_name")).toEqual(["Raymond Kessler", "Tessa Marlow", "Graham Pruitt", "Simone Laurent"]);
  });

  it("does not send the same draft or the same text twice", async () => {
    const draft = await demo.call("podium_send_message", toWebb);
    await demo.call("podium_send_message", { confirm: true, draft_id: draft.draft_id });
    const messages = demo.backend.podium.messages.get(WEBB)!.length;
    const again = await demo.ask("podium_send_message", { confirm: true, draft_id: draft.draft_id });
    expect(again.text).not.toContain("sent_to_podium");
    const second = await demo.call("podium_send_message", toWebb);
    const repeated = await demo.ask("podium_send_message", { confirm: true, draft_id: second.draft_id });
    expect(repeated.text).not.toContain("sent_to_podium");
    expect(repeated.text).toMatch(/15 minutes|already/i);
    expect(demo.backend.podium.messages.get(WEBB)).toHaveLength(messages);
  });

  it("refuses a customer who opted out", async () => {
    const refused = await demo.call("podium_send_message", { channel_type: "phone", to: "+15555550118", body: "Hello Rosalind" });
    expect(refused.status).toBe("not_sent_opted_out");
    expect(refused).not.toHaveProperty("draft_id");
  });

  it("scene: the message card, sent by its button or cancelled", async () => {
    const card = await demo.call("podium_preview_message", toWebb);
    expect(card).toMatchObject({ status: "draft_not_sent", text: TEXT, recipient: { name: "Marcus Webb" } });
    expect(await demo.call("podium_message_draft_status", { draft_id: card.draft_id })).toMatchObject({ state: "waiting" });
    await demo.call("podium_send_approved_message", { draft_id: card.draft_id });
    expect(await demo.call("podium_message_draft_status", { draft_id: card.draft_id })).toMatchObject({ state: "sent" });
    const other = await demo.call("podium_preview_message", { ...toWebb, body: "Never mind." });
    await demo.call("podium_cancel_message_draft", { draft_id: other.draft_id });
    expect(await demo.call("podium_message_draft_status", { draft_id: other.draft_id })).toMatchObject({ state: "cancelled" });
    const late = await demo.ask("podium_send_approved_message", { draft_id: other.draft_id });
    expect(late.text).not.toContain("sent_to_podium");
    expect(demo.backend.podium.messages.get(WEBB)!.filter((row) => row.body === "Never mind.")).toEqual([]);
  });

  it("scene: who left a voicemail today", async () => {
    const calls = await demo.call("podium_list_calls", { updated_since: "2026-12-16T05:00:00Z", limit: 50 });
    const voicemails = calls.results.filter((row: Json) => row.has_voicemail);
    expect(voicemails).toHaveLength(2);
    const details = await Promise.all(voicemails.map((row: Json) => demo.call("podium_get_call", { uid: row.uid })));
    expect(details.map((row) => row.voicemail.transcript).filter(Boolean)).toEqual([expect.stringContaining("Peter Quade")]);
  });

  it.each([{ phone: "555-555-0110" }, { email: "ellen.hartley@example.com" }])(
    "does not rename a matching contact on the first create call (%j)", async (channel) => {
      const [office] = (await demo.call("podium_list_locations")).results;
      const draft = await demo.call("podium_create_contact", { name: "Nora Whitcomb", ...channel, location_uids: [office.uid] });
      const current = await demo.call("podium_get_contact", { identifier: "+15555550110" });
      expect(current.contact.name).toBe("Ellen Hartley");
      expect(draft).toMatchObject({ status: "draft_not_sent", before: { name: "Ellen Hartley" }, after: { name: "Nora Whitcomb" } });
      const accepted = await demo.call("podium_create_contact", { confirm: true, draft_id: draft.draft_id });
      expect(accepted).toMatchObject({ status: "accepted", verified: false });
      const verified = await demo.call("podium_get_contact", { identifier: "+15555550110" });
      expect(verified.contact).toMatchObject({ uid: current.contact.uid, name: "Nora Whitcomb" });
    },
  );

  it("notes a conversation, and creates and updates a contact", async () => {
    await demo.call("podium_create_conversation_note", { conversation_uid: WEBB, body: "Compares quotes; call before 5." });
    expect([...demo.backend.podium.notes.values()]).toMatchObject([{ conversationUid: WEBB, senderName: "demo.user@summit-roofing.example" }]);
    const [office] = (await demo.call("podium_list_locations")).results;
    const draft = await demo.call("podium_create_contact", { name: "Nora Whitcomb", phone: "555-555-0139", location_uids: [office.uid] });
    expect(draft).toMatchObject({ before: null, matched_by: [] });
    expect(await demo.call("podium_create_contact", { confirm: true, draft_id: draft.draft_id })).toMatchObject({ status: "accepted", verified: false });
    const { result } = await confirmed("podium_update_contact", { identifier: "+15555550139", email: "nora.whitcomb@example.com" });
    expect(result.status).toBe("accepted");
    const contact = await demo.call("podium_get_contact", { identifier: "nora.whitcomb@example.com" });
    expect(JSON.stringify(contact)).toContain("+15555550139");
  });

  it("scene: everything about one customer in both systems", async () => {
    const all = await demo.call("ops_customer_360", { phone: "555-555-0110" });
    expect(all.jobnimbus).toMatchObject({ status: "ok", contacts: [{ jnid: "contact-hartley" }] });
    expect(names(all.jobnimbus.jobs.results, "jnid").sort()).toEqual(["job-hartley-birch", "job-hartley-linden"]);
    expect(JSON.stringify(all.podium)).toContain("I will text you as soon as the install day is set.");
  });
});

it("describes the actual write boundary for a read-only ops allowlist", async () => {
  const reader = await startDemo({ OPS_MCP_PROFILE: "ops", OPS_MCP_ALLOWED_TOOLS: "jobnimbus_get_job,ops_connection_info" });
  try {
    expect((await reader.call("ops_connection_info")).permissions.writes_enabled).toBe(false);
    expect(reader.client.getInstructions()).toContain("Every exposed tool is read-only");
    expect(reader.client.getInstructions()).not.toContain("jobnimbus_update_job");
  } finally { await reader.close(); }
});
