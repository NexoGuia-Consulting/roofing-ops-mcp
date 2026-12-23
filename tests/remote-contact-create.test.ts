import { localConfirmations } from "../src/jobnimbus/confirmations.js";
import { MemoryConfirmations } from "./support/memory-confirmations.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { JobNimbusClient } from "../src/jobnimbus/client.js";
import { handleMcpRequest, type McpHandlerEnv } from "../src/remote/mcp-handler.js";
import type { AuditStore } from "../src/remote/audit.js";

// These fixtures swap the fake HTTP provider between calls on one local server.
let confirmations: ReturnType<typeof localConfirmations>;
beforeEach(() => { confirmations = localConfirmations(); });
const config = loadConfig({ JOBNIMBUS_API_KEY: "private-test-key", OPS_MCP_PROFILE: "ops" });
type Outcome = { status: string; draft_id?: string; contact?: unknown; workflow_check?: string; possible_duplicates?: Record<string, unknown>[]; next_step?: string; warnings: string[]; duplicate_check_complete?: boolean };
const create = (client: JobNimbusClient, input: Parameters<JobNimbusClient["createContact"]>[0]) => client.createContact(input) as Promise<Outcome>;
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
/** Drafts, then confirms with the draft's draft_id (and any extra confirm fields). */
const draftThenConfirm = async (client: JobNimbusClient, input: Parameters<JobNimbusClient["createContact"]>[0], extra: Record<string, unknown> = {}) => {
  const draft = await create(client, input);
  return create(client, { ...input, confirm: true, draft_id: draft.draft_id, ...extra });
};
const POSTS = (fetchMock: ReturnType<typeof vi.fn>) => fetchMock.mock.calls.filter((call) => (call[1] as RequestInit | undefined)?.method === "POST");

const SETTINGS = {
  workflows: [
    { id: 3, object_type: "contact", name: "Customer", is_active: true, status: [{ id: 301, name: "Active", is_active: true, order: 1 }, { id: 302, name: "Inactive", is_active: true, order: 0 }] },
    { id: 1, object_type: "job", name: "Retail", is_active: true, status: [{ id: 104, name: "Signed Contract", order: 4 }] },
  ],
  sources: [{ JobSourceId: 1, SourceName: "Referral", IsActive: true }],
};

const BETTY = {
  first_name: "Betty Ann", last_name: "Lambert",
  address_line1: "7 Juniper Place", city: "Cedar Ridge", state_text: "oh", zip: "00128",
  home_phone: "(555) 555-0167",
};

const BETTY_EMAIL = { ...BETTY, email: "betty.lambert@example.com" };

/** Answers GETs by path; records every request. Phone, email and name lookups can be answered separately. */
function provider(options: { duplicates?: unknown[]; phoneMatches?: unknown[]; emailMatches?: unknown[]; nameMatches?: unknown[]; created?: unknown; settingsStatus?: number; lookupStatus?: number } = {}) {
  return vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    if (init?.method === "POST") return json(options.created ?? { jnid: "new-contact", type: "contact", first_name: "Betty Ann", last_name: "Lambert", record_type_name: "Customer", status_name: "Active", home_phone: "5555550167" });
    if (url.pathname.endsWith("/account/settings")) return options.settingsStatus ? json({}, options.settingsStatus) : json(SETTINGS);
    if (url.pathname.endsWith("/contacts")) {
      if (options.lookupStatus) return json({}, options.lookupStatus);
      const filter = url.searchParams.get("filter") ?? "";
      const rows = filter.includes("display_name")
        ? options.nameMatches ?? []
        : filter.includes("email")
          ? options.emailMatches ?? options.duplicates ?? []
          : options.phoneMatches ?? options.duplicates ?? [];
      return json({ count: rows.length, results: rows });
    }
    if (url.pathname.endsWith("/jobs")) return json({ count: 0, results: [] });
    return json({}, 404);
  });
}

describe("jobnimbus create contact", () => {
  it("returns a draft without writing, with validated workflow and 10-digit phone", async () => {
    const fetchMock = provider();
    const result = await create(new JobNimbusClient(config, fetchMock), BETTY);
    expect(result.status).toBe("draft_not_created");
    expect(result.contact).toEqual({
      record_type_name: "Customer", status_name: "Active",
      first_name: "Betty Ann", last_name: "Lambert", address_line1: "7 Juniper Place", city: "Cedar Ridge", zip: "00128",
      state_text: "OH", home_phone: "5555550167",
    });
    expect(result.workflow_check).toBe("verified");
    expect(result.possible_duplicates).toEqual([]);
    expect(result.draft_id).toMatch(/^d[0-9a-f]{8}_[0-9a-f]{32}$/);
    expect(result.next_step).toContain("draft_id");
    expect(fetchMock.mock.calls.every((call) => (call[1]?.method ?? "GET") === "GET")).toBe(true);
  });

  it("creates exactly once with confirm=true and the draft's draft_id", async () => {
    const fetchMock = provider();
    const result = await draftThenConfirm(new JobNimbusClient(config, fetchMock), BETTY);
    expect(result.status).toBe("created");
    const posts = fetchMock.mock.calls.filter((call) => call[1]?.method === "POST");
    expect(posts).toHaveLength(1);
    expect(String(posts[0]![0])).toBe("https://app.jobnimbus.com/api1/contacts");
    expect(JSON.parse(String(posts[0]![1]!.body))).toMatchObject({ first_name: "Betty Ann", home_phone: "5555550167", record_type_name: "Customer", status_name: "Active" });
    expect(JSON.parse(String(posts[0]![1]!.body))).not.toHaveProperty("display_name");
  });

  it("blocks a confirmed create when the phone already exists, unless allow_duplicate", async () => {
    const existing = { jnid: "c1", number: "9107", display_name: "Betty Lambert", home_phone: "555-555-0167" };
    const fetchMock = provider({ duplicates: [existing] });
    const client = new JobNimbusClient(config, fetchMock);
    const blocked = await draftThenConfirm(client, BETTY);
    expect(blocked.status).toBe("blocked_possible_duplicate");
    expect(blocked.possible_duplicates?.[0]).toMatchObject({ jnid: "c1", matched_on: ["phone"] });
    expect(blocked.next_step).toContain("draft_id");
    expect(fetchMock.mock.calls.some((call) => call[1]?.method === "POST")).toBe(false);

    // allow_duplicate is not part of the draft_id: the same id creates once.
    const allowed = await create(client, { ...BETTY, confirm: true, draft_id: blocked.draft_id, allow_duplicate: true });
    expect(allowed.status).toBe("created");
    expect(POSTS(fetchMock)).toHaveLength(1);
  });

  it("refuses confirm=true without a draft_id before any request", async () => {
    const fetchMock = provider();
    const client = new JobNimbusClient(config, fetchMock);
    await expect(client.createContact({ ...BETTY, confirm: true })).rejects.toThrow(/needs the draft_id.*No record was created/);
    await expect(client.createContact({ ...BETTY, confirm: true, allow_duplicate: true })).rejects.toThrow(/needs the draft_id/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a malformed draft_id before any request", async () => {
    const fetchMock = provider();
    await expect(new JobNimbusClient(config, fetchMock).createContact({ ...BETTY, confirm: true, draft_id: "abc" })).rejects.toThrow(/draft_id/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("blocks with a new draft when a field changed since the approved draft", async () => {
    const fetchMock = provider();
    const client = new JobNimbusClient(config, fetchMock);
    const draft = await create(client, BETTY);
    const changed = await create(client, { ...BETTY, city: "Maple Hollow", confirm: true, draft_id: draft.draft_id });
    expect(changed.status).toBe("blocked_changed_since_draft");
    expect(changed.draft_id).toMatch(/^d[0-9a-f]{8}_[0-9a-f]{32}$/);
    expect(changed.draft_id).not.toBe(draft.draft_id);
    expect(changed.contact).toMatchObject({ city: "Maple Hollow" });
    expect(changed.next_step).toContain("This call sent no write. Check JobNimbus for a previous attempt.");
    expect(POSTS(fetchMock)).toHaveLength(0);
    // The new draft's id then creates once.
    const created = await create(client, { ...BETTY, city: "Maple Hollow", confirm: true, draft_id: changed.draft_id });
    expect(created.status).toBe("created");
    expect(POSTS(fetchMock)).toHaveLength(1);
  });

  it("blocks with a new draft when a possible duplicate appeared since the approved draft, even with allow_duplicate", async () => {
    const client = (fetchMock: typeof fetch) => new JobNimbusClient(config, fetchMock);
    const draft = await create(client(provider()), BETTY);
    expect(draft.possible_duplicates).toEqual([]);
    const later = provider({ duplicates: [{ jnid: "c7", number: "9108", display_name: "B Lambert", home_phone: "5555550167" }] });
    const blocked = await create(client(later), { ...BETTY, confirm: true, draft_id: draft.draft_id, allow_duplicate: true });
    expect(blocked.status).toBe("blocked_changed_since_draft");
    expect(blocked.possible_duplicates?.[0]).toMatchObject({ jnid: "c7" });
    expect(blocked.draft_id).not.toBe(draft.draft_id);
    expect(POSTS(later)).toHaveLength(0);
  });

  it("gives distinct ids with the same fingerprint for the same contact and duplicates in any order", async () => {
    const one = { jnid: "c1", display_name: "A", home_phone: "5555550167" };
    const two = { jnid: "c2", display_name: "B", home_phone: "5555550167" };
    const a = await create(new JobNimbusClient(config, provider({ duplicates: [one, two] })), BETTY);
    const b = await create(new JobNimbusClient(config, provider({ duplicates: [two, one] })), { ...BETTY, home_phone: "555.555.0167" });
    expect(a.draft_id).not.toBe(b.draft_id);
    expect(a.draft_id?.slice(0, 9)).toBe(b.draft_id?.slice(0, 9));
  });

  it("flags a same-name contact as a possible duplicate", async () => {
    const fetchMock = provider({ nameMatches: [{ jnid: "c2", display_name: "betty ann lambert", city: "Maple Hollow" }, { jnid: "c3", display_name: "Betty Ann Lambert-Smith" }] });
    const draft = await create(new JobNimbusClient(config, fetchMock), BETTY);
    expect(draft.possible_duplicates).toEqual([expect.objectContaining({ jnid: "c2", matched_on: ["name"] })]);
    expect(draft.next_step).toContain("allow_duplicate=true");
  });

  it("rejects an unknown workflow or status before any write, listing the valid ones", async () => {
    const fetchMock = provider();
    const client = new JobNimbusClient(config, fetchMock);
    const confirm = { confirm: true, draft_id: "d00000000" };
    await expect(client.createContact({ ...BETTY, record_type_name: "Supplier", ...confirm })).rejects.toThrow(/Customer/);
    await expect(client.createContact({ ...BETTY, status_name: "Gone", ...confirm })).rejects.toThrow(/Active, Inactive/);
    await expect(client.createContact({ ...BETTY, source_name: "Billboard", ...confirm })).rejects.toThrow(/Referral/);
    expect(fetchMock.mock.calls.some((call) => call[1]?.method === "POST")).toBe(false);
  });

  it("validates input before any request", async () => {
    const fetchMock = provider();
    const client = new JobNimbusClient(config, fetchMock);
    await expect(client.createContact({ city: "Maple Hollow" })).rejects.toThrow(/name or a company/);
    await expect(client.createContact({ ...BETTY, home_phone: "555-0167" })).rejects.toThrow(/10-digit/);
    await expect(client.createContact({ ...BETTY, zip: "0012" })).rejects.toThrow(/ZIP/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  /** A client whose read retry does not wait (a 503 is read twice). */
  const quick = (fetchMock: typeof fetch) => new JobNimbusClient(config, fetchMock, { sleep: async () => undefined }, confirmations);
  const LOOKUPS = (fetchMock: ReturnType<typeof vi.fn>) => fetchMock.mock.calls.filter((call) => new URL(String(call[0])).pathname.endsWith("/contacts") && (call[1] as RequestInit | undefined)?.method !== "POST");

  it.each([503, 400])("refuses a confirm whose duplicate check fails (HTTP %i), even with allow_duplicate; the same confirm creates once the check works", async (status) => {
    const draft = await create(quick(provider()), BETTY);
    expect(draft.possible_duplicates).toEqual([]);
    for (const allow_duplicate of [false, true]) {
      const failing = provider({ lookupStatus: status });
      const blocked = await create(quick(failing), { ...BETTY, confirm: true, draft_id: draft.draft_id, allow_duplicate });
      expect(blocked).toMatchObject({ status: "blocked_duplicate_check_incomplete", duplicate_check_complete: false, draft_id: draft.draft_id, contact: draft.contact });
      expect(blocked.next_step).toBe("This call sent no write because the duplicate check could not finish. Check JobNimbus for a previous attempt before considering another confirmation. Do not retry automatically.");
      expect(blocked.warnings.join(" ")).toContain("could not read every possible match");
      expect(POSTS(failing)).toHaveLength(0);
      // Every lookup was tried: twice for a 503 (one retry), once for a 400.
      expect(LOOKUPS(failing)).toHaveLength(status === 503 ? 4 : 2);
    }
    const ok = provider();
    const created = await create(quick(ok), { ...BETTY, confirm: true, draft_id: draft.draft_id });
    expect(created.status).toBe("created");
    expect(POSTS(ok)).toHaveLength(1);
  });

  it("refuses an incomplete check before comparing draft_ids, so a duplicate that could not be read never gives a changed draft", async () => {
    const existing = { jnid: "c1", number: "9107", display_name: "Betty Lambert", home_phone: "555-555-0167" };
    const draft = await create(quick(provider({ duplicates: [existing] })), BETTY);
    expect(draft.possible_duplicates).toHaveLength(1);
    const failing = provider({ lookupStatus: 503 });
    const blocked = await create(quick(failing), { ...BETTY, confirm: true, draft_id: draft.draft_id, allow_duplicate: true });
    expect(blocked.status).toBe("blocked_duplicate_check_incomplete");
    expect(POSTS(failing)).toHaveLength(0);
  });

  it("still drafts when the duplicate check cannot finish, and says the confirm will be refused", async () => {
    const failing = provider({ lookupStatus: 503 });
    const draft = await create(quick(failing), BETTY) as Outcome & { duplicate_check_complete?: boolean };
    expect(draft.status).toBe("draft_not_created");
    expect(draft.duplicate_check_complete).toBe(false);
    expect(draft.draft_id).toMatch(/^d[0-9a-f]{8}_[0-9a-f]{32}$/);
    expect(draft.next_step).toContain("a confirm will be refused until it completes");
    expect(POSTS(failing)).toHaveLength(0);
  });

  it("still drafts when settings cannot be read, and says so", async () => {
    const draft = await create(new JobNimbusClient(config, provider({ settingsStatus: 403 })), BETTY);
    expect(draft.workflow_check).toBe("not_verified");
    expect(draft.warnings.join(" ")).toContain("not checked");
  });

  const namedContact = (jnid: unknown, extra: Record<string, unknown> = {}) => ({
    jnid, display_name: "Betty Ann Lambert", city: "Cedar Ridge", ...extra,
  });
  const phoneContact = (jnid: string) => ({ jnid, display_name: `Phone ${jnid}`, home_phone: "5555550167" });
  const UNUSABLE_NAME_ROWS: [string, unknown][] = [
    ["missing", { display_name: "Betty Ann Lambert" }],
    ["null", namedContact(null)],
    ["empty", namedContact("")],
    ["blank", namedContact("   ")],
    ["padded", namedContact(" c1 ")],
    ["number", namedContact(12)],
    ["invalid characters", namedContact("c/1")],
    ["65 characters", namedContact("a".repeat(65))],
    ["not an object", "not-a-row"],
  ];
  const eightPhone = Array.from({ length: 8 }, (_, i) => phoneContact(`p${i + 1}`));
  const fourName = Array.from({ length: 4 }, (_, i) => namedContact(`n${i + 1}`));
  const twelveCombined = { phoneMatches: eightPhone, nameMatches: fourName };

  it.each(UNUSABLE_NAME_ROWS)("blocks a confirm when a name lookup row has an unusable ID (%s), even with allow_duplicate", async (_label, row) => {
    const draft = await create(quick(provider()), BETTY);
    expect(draft.status).toBe("draft_not_created");
    expect(draft.draft_id).toMatch(/^d[0-9a-f]{8}_[0-9a-f]{32}$/);
    const failing = provider({ nameMatches: [row] });
    const blocked = await create(quick(failing), { ...BETTY, confirm: true, draft_id: draft.draft_id, allow_duplicate: true });
    expect(blocked.status).toBe("blocked_duplicate_check_incomplete");
    expect(blocked.duplicate_check_complete).toBe(false);
    expect(POSTS(failing)).toHaveLength(0);
  });

  it("keeps a readable name match when an unusable ID sits beside it, and still blocks the confirm", async () => {
    const draft = await create(quick(provider()), BETTY);
    const failing = provider({ nameMatches: [namedContact("c2"), namedContact(null)] });
    const blocked = await create(quick(failing), { ...BETTY, confirm: true, draft_id: draft.draft_id, allow_duplicate: true });
    expect(blocked.status).toBe("blocked_duplicate_check_incomplete");
    expect(blocked.duplicate_check_complete).toBe(false);
    expect(blocked.possible_duplicates).toEqual([expect.objectContaining({ jnid: "c2", matched_on: ["name"] })]);
    expect(POSTS(failing)).toHaveLength(0);
  });

  it("blocks a confirm when the phone lookup returns an unusable ID, with email and name lookups clean", async () => {
    const draft = await create(quick(provider()), BETTY_EMAIL);
    const failing = provider({ phoneMatches: [{ jnid: null, home_phone: "5555550167" }], emailMatches: [], nameMatches: [] });
    const blocked = await create(quick(failing), { ...BETTY_EMAIL, confirm: true, draft_id: draft.draft_id, allow_duplicate: true });
    expect(blocked.status).toBe("blocked_duplicate_check_incomplete");
    expect(blocked.duplicate_check_complete).toBe(false);
    expect(POSTS(failing)).toHaveLength(0);
  });

  it("blocks a confirm when the email lookup returns an unusable ID, with phone and name lookups clean", async () => {
    const draft = await create(quick(provider()), BETTY_EMAIL);
    const failing = provider({ phoneMatches: [], emailMatches: [{ jnid: " c9 ", email: "betty.lambert@example.com" }], nameMatches: [] });
    const blocked = await create(quick(failing), { ...BETTY_EMAIL, confirm: true, draft_id: draft.draft_id, allow_duplicate: true });
    expect(blocked.status).toBe("blocked_duplicate_check_incomplete");
    expect(blocked.duplicate_check_complete).toBe(false);
    expect(POSTS(failing)).toHaveLength(0);
  });

  it("lists every combined phone and name match on a complete draft", async () => {
    const draft = await create(quick(provider(twelveCombined)), BETTY);
    expect(draft.status).toBe("draft_not_created");
    expect(draft.duplicate_check_complete).toBe(true);
    expect(draft.possible_duplicates).toHaveLength(12);
    expect(draft.possible_duplicates?.map((row) => row.jnid).sort()).toEqual(["n1", "n2", "n3", "n4", "p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8"]);
  });

  it.each([
    ["a match after the tenth is added", { phoneMatches: eightPhone, nameMatches: [...fourName, namedContact("n5")] }],
    ["a match after the tenth disappears", { phoneMatches: eightPhone, nameMatches: fourName.slice(0, 3) }],
    ["a match after the tenth is replaced", { phoneMatches: eightPhone, nameMatches: [...fourName.slice(0, 3), namedContact("n9")] }],
  ])("blocks a confirm when %s, even with allow_duplicate", async (_label, later) => {
    const draft = await create(quick(provider(twelveCombined)), BETTY);
    expect(draft.possible_duplicates).toHaveLength(12);
    const failing = provider(later);
    const blocked = await create(quick(failing), { ...BETTY, confirm: true, draft_id: draft.draft_id, allow_duplicate: true });
    expect(blocked.status).toBe("blocked_changed_since_draft");
    expect(blocked.draft_id).toMatch(/^d[0-9a-f]{8}_[0-9a-f]{32}$/);
    expect(blocked.draft_id).not.toBe(draft.draft_id);
    expect(POSTS(failing)).toHaveLength(0);
  });

  it("creates once when the unchanged combined set returns in a different order, and refuses a replay", async () => {
    const draft = await create(quick(provider(twelveCombined)), BETTY);
    expect(draft.possible_duplicates).toHaveLength(12);
    const later = provider({ phoneMatches: [...eightPhone].reverse(), nameMatches: [...fourName].reverse() });
    const created = await create(quick(later), { ...BETTY, confirm: true, draft_id: draft.draft_id, allow_duplicate: true });
    expect(created.status).toBe("created");
    expect(POSTS(later)).toHaveLength(1);
    await expect(create(quick(later), { ...BETTY, confirm: true, draft_id: draft.draft_id, allow_duplicate: true })).rejects.toThrow(/already used/);
    expect(POSTS(later)).toHaveLength(1);
  });

  it("blocks a confirm when the name page has more rows than requested", async () => {
    const draft = await create(quick(provider()), BETTY);
    const oversized = provider({ nameMatches: Array.from({ length: 11 }, (_, i) => namedContact(`n${i + 1}`)) });
    const blocked = await create(quick(oversized), { ...BETTY, confirm: true, draft_id: draft.draft_id, allow_duplicate: true });
    expect(blocked.status).toBe("blocked_duplicate_check_incomplete");
    expect(blocked.duplicate_check_complete).toBe(false);
    expect(POSTS(oversized)).toHaveLength(0);
  });
});

class MemoryAudit implements AuditStore {
  private confirmations = new MemoryConfirmations();
  rows: Record<string, unknown>[] = [];
  /** tool_usage rows (the usage log), kept apart from the write audit rows. */
  usage: unknown[][] = [];
  prepare(query: string) {
    if (query.includes("tool_usage")) {
      return { bind: (...values: unknown[]) => ({ first: async () => null, run: async () => { this.usage.push(values); return {}; } }) };
    }
    return {
      bind: (...values: unknown[]) => ({
        first: async () => null,
        run: async () => {
          if (query.includes("jobnimbus_confirmations")) return this.confirmations.run(query, values);
          if (query.startsWith("INSERT")) this.rows.push({ id: values[0], email: values[2], action: values[3], target_id: values[4], outcome: "pending" });
          else Object.assign(this.rows.find((row) => row.id === values[3]) ?? {}, { outcome: values[1] });
          return { success: true, meta: { changes: 1 } };
        },
      }),
    };
  }
}

const rpc = (name: string, args: Record<string, unknown>) => new Request("https://mcp.example/mcp", {
  method: "POST",
  headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
});

describe("remote create contact audit", () => {
  const env = (audit: MemoryAudit): McpHandlerEnv => ({ JOBNIMBUS_API_KEY: "k", USER_ROLES: JSON.stringify({ "ops@summit-roofing.example": "ops", "reader@summit-roofing.example": "readonly" }), AUDIT_DB: audit });

  it("audits only the confirmed create, never the draft", async () => {
    const audit = new MemoryAudit();
    const fetchMock = provider();
    const draftResponse = await handleMcpRequest(rpc("jobnimbus_create_contact", BETTY), env(audit), "ops@summit-roofing.example", fetchMock);
    const draft = JSON.parse(((await draftResponse.json()) as { result: { content: { text: string }[] } }).result.content[0]!.text) as Outcome;
    expect(draft.draft_id).toMatch(/^d[0-9a-f]{8}_[0-9a-f]{32}$/);
    expect(audit.rows).toHaveLength(0);
    const response = await handleMcpRequest(rpc("jobnimbus_create_contact", { ...BETTY, confirm: true, draft_id: draft.draft_id }), env(audit), "ops@summit-roofing.example", fetchMock);
    const body = (await response.json()) as { result: { isError?: boolean; content: { text: string }[] } };
    expect(body.result.isError).toBeFalsy();
    expect(body.result.content[0]!.text).toContain("\"status\":\"created\"");
    expect(POSTS(fetchMock)).toHaveLength(1);
    expect(audit.rows).toEqual([expect.objectContaining({ email: "ops@summit-roofing.example", action: "create_contact", outcome: "ok" })]);
    expect(JSON.stringify(audit.rows)).not.toContain("Lambert");
  });

  it("refuses confirm=true without a draft_id: an error, no request and no audit row", async () => {
    const audit = new MemoryAudit();
    const fetchMock = provider();
    const response = await handleMcpRequest(rpc("jobnimbus_create_contact", { ...BETTY, confirm: true }), env(audit), "ops@summit-roofing.example", fetchMock);
    const body = (await response.json()) as { result: { isError?: boolean; content: { text: string }[] } };
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0]!.text).toContain("No record was created");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(audit.rows).toHaveLength(0);
  });

  it.each([503, 400])("writes no audit row and sends no POST when the confirm's duplicate check fails (HTTP %i), then creates once with one row", async (status) => {
    const audit = new MemoryAudit();
    const draftResponse = await handleMcpRequest(rpc("jobnimbus_create_contact", BETTY), env(audit), "ops@summit-roofing.example", provider());
    const draft = JSON.parse(((await draftResponse.json()) as { result: { content: { text: string }[] } }).result.content[0]!.text) as Outcome;
    const failing = provider({ lookupStatus: status });
    const response = await handleMcpRequest(rpc("jobnimbus_create_contact", { ...BETTY, confirm: true, draft_id: draft.draft_id, allow_duplicate: true }), env(audit), "ops@summit-roofing.example", failing);
    const body = (await response.json()) as { result: { isError?: boolean; content: { text: string }[] } };
    expect(body.result.isError).toBeFalsy();
    expect(body.result.content[0]!.text).toContain("\"status\":\"blocked_duplicate_check_incomplete\"");
    expect(POSTS(failing)).toHaveLength(0);
    expect(audit.rows).toHaveLength(0);
    const ok = provider();
    const created = await handleMcpRequest(rpc("jobnimbus_create_contact", { ...BETTY, confirm: true, draft_id: draft.draft_id }), env(audit), "ops@summit-roofing.example", ok);
    expect(((await created.json()) as { result: { content: { text: string }[] } }).result.content[0]!.text).toContain("\"status\":\"created\"");
    expect(POSTS(ok)).toHaveLength(1);
    expect(audit.rows).toEqual([expect.objectContaining({ action: "create_contact", outcome: "ok" })]);
  });

  it("writes no audit row when the draft changed since approval", async () => {
    const audit = new MemoryAudit();
    const fetchMock = provider();
    const response = await handleMcpRequest(rpc("jobnimbus_create_contact", { ...BETTY, confirm: true, draft_id: "d00000000" }), env(audit), "ops@summit-roofing.example", fetchMock);
    const body = (await response.json()) as { result: { isError?: boolean; content: { text: string }[] } };
    expect(body.result.content[0]!.text).toContain("blocked_changed_since_draft");
    expect(POSTS(fetchMock)).toHaveLength(0);
    expect(audit.rows).toHaveLength(0);
  });

  it("advertises draft_id with its pattern", async () => {
    const response = await handleMcpRequest(new Request("https://mcp.example/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    }), env(new MemoryAudit()), "ops@summit-roofing.example", provider());
    const body = (await response.json()) as { result: { tools: { name: string; inputSchema: { properties: Record<string, { pattern?: string }> } }[] } };
    for (const name of ["jobnimbus_create_contact", "jobnimbus_create_job"]) {
      const tool = body.result.tools.find((t) => t.name === name);
      expect(tool?.inputSchema.properties.draft_id?.pattern).toBe("^d[0-9a-f]{8}(?:_[0-9a-f]{32})?$");
    }
  });

  it("is not available to readonly users", async () => {
    const response = await handleMcpRequest(rpc("jobnimbus_create_contact", { ...BETTY, confirm: true }), env(new MemoryAudit()), "reader@summit-roofing.example", provider());
    const body = (await response.json()) as { result?: { isError?: boolean }; error?: unknown };
    expect(body.error ?? body.result?.isError).toBeTruthy();
  });
});
