import { localConfirmations } from "../src/jobnimbus/confirmations.js";
import { MemoryConfirmations } from "./support/memory-confirmations.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { JobNimbusClient } from "../src/jobnimbus/client.js";
import { handleMcpRequest, type McpHandlerEnv } from "../src/remote/mcp-handler.js";
import type { AuditStore } from "../src/remote/audit.js";
import { insertedRow } from "./support/audit-insert.js";

// These fixtures swap the fake HTTP provider between calls on one local server.
let confirmations: ReturnType<typeof localConfirmations>;
beforeEach(() => { confirmations = localConfirmations(); });
const config = loadConfig({ JOBNIMBUS_API_KEY: "private-test-key", OPS_MCP_PROFILE: "ops" });
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

const SETTINGS = {
  workflows: [
    { object_type: "job", name: "Retail", is_active: true, status: [{ name: "Estimate Sent", order: 3 }, { name: "Lead", order: 1 }, { name: "Signed Contract", order: 4 }] },
    { object_type: "job", name: "Insurance", is_active: true, status: [{ name: "Lead", order: 1 }] },
    { object_type: "contact", name: "Customer", is_active: true, status: [{ name: "Active", order: 1 }] },
  ],
  sources: [{ SourceName: "Referral", IsActive: true }],
};
const CONTACT = { jnid: "c1", number: "9106", is_active: true, display_name: "Betty Ann Lambert", first_name: "Betty Ann", last_name: "Lambert", address_line1: "7 Juniper Place", city: "Cedar Ridge", state_text: "OH", zip: "00128" };
const USERS = { users: [{ id: "rep1", first_name: "Dale", last_name: "B", is_active: true }, { id: "old", first_name: "Old", last_name: "Rep", is_active: false }] };

type Outcome = { status: string; draft_id?: string; job?: Record<string, unknown>; possible_duplicates?: Record<string, unknown>[]; warnings: string[]; next_step?: string; sales_rep?: string | null; duplicate_check_complete?: boolean };

function provider(options: { jobs?: unknown[]; created?: Record<string, unknown>; contact?: unknown; lookupStatus?: number } = {}) {
  return vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      return json(options.created ?? { jnid: "new-job", type: "job", ...body });
    }
    if (url.pathname.endsWith("/contacts/c1")) return json(options.contact ?? CONTACT);
    if (url.pathname.includes("/contacts/")) return json({}, 404);
    if (url.pathname.endsWith("/account/settings")) return json(SETTINGS);
    if (url.pathname.endsWith("/account/users")) return json(USERS);
    if (url.pathname.endsWith("/jobs") && options.lookupStatus) return json({}, options.lookupStatus);
    if (url.pathname.endsWith("/jobs")) { const rows = options.jobs ?? []; return json({ count: rows.length, results: rows }); }
    return json({}, 404);
  });
}
/** The read retry does not wait here (a 503 is read twice). */
const create = (fetchMock: typeof fetch, input: Record<string, unknown>) => new JobNimbusClient(config, fetchMock, { sleep: async () => undefined }, confirmations).createJob(input as never) as Promise<Outcome>;
/** Drafts, then confirms with the draft's draft_id (and any extra confirm fields). */
const draftThenConfirm = async (fetchMock: typeof fetch, input: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
  const draft = await create(fetchMock, input);
  return create(fetchMock, { ...input, confirm: true, draft_id: draft.draft_id, ...extra });
};
const POSTS = (fetchMock: ReturnType<typeof vi.fn>) => fetchMock.mock.calls.filter((call) => (call[1] as RequestInit | undefined)?.method === "POST");

describe("jobnimbus create job", () => {
  it("drafts with the default workflow and status: first status, address name, contact address", async () => {
    const fetchMock = provider();
    const draft = await create(fetchMock, { contact_id: "c1", workflow: "retail" });
    expect(draft.status).toBe("draft_not_created");
    expect((draft as unknown as { job: unknown }).job).toEqual({
      name: "7 Juniper Place", record_type_name: "Retail", status_name: "Lead", primary: { id: "c1" },
      address_line1: "7 Juniper Place", city: "Cedar Ridge", state_text: "OH", zip: "00128",
    });
    expect(draft.warnings.join(" ")).toContain("copied from the contact");
    expect(draft.draft_id).toMatch(/^d[0-9a-f]{8}_[0-9a-f]{32}$/);
    expect(draft.next_step).toContain("draft_id");
    expect(fetchMock.mock.calls.every((call) => (call[1]?.method ?? "GET") === "GET")).toBe(true);
  });

  it("adds the last name when a job with that name exists elsewhere, without blocking", async () => {
    const fetchMock = provider({ jobs: [{ jnid: "j9", name: "7 Juniper Place", address_line1: "9 Maple Street", is_active: true, primary: { id: "other" } }] });
    const result = await draftThenConfirm(fetchMock, { contact_id: "c1", workflow: "Retail" });
    expect(result.status).toBe("created");
    expect(POSTS(fetchMock)).toHaveLength(1);
    const post = fetchMock.mock.calls.find((call) => call[1]?.method === "POST")!;
    expect(JSON.parse(String(post[1]!.body)).name).toBe("7 Juniper Place - Lambert");
  });

  it("blocks a confirmed create when an active job exists at the same address, unless allow_duplicate", async () => {
    const existing = { jnid: "j1", number: "9105", name: "7 Juniper Place", address_line1: "7 Juniper Place", city: "Cedar Ridge", record_type_name: "Retail", status_name: "Lead", is_active: true, primary: { id: "c1", name: "Betty Ann Lambert" } };
    const fetchMock = provider({ jobs: [existing] });
    const blocked = await draftThenConfirm(fetchMock, { contact_id: "c1", workflow: "Retail" });
    expect(blocked.status).toBe("blocked_possible_duplicate");
    expect(blocked.possible_duplicates?.[0]).toMatchObject({ jnid: "j1", same_contact: true, matched_on: ["address", "name"] });
    expect(blocked.next_step).toContain("draft_id");
    expect(fetchMock.mock.calls.some((call) => call[1]?.method === "POST")).toBe(false);
    // allow_duplicate is not part of the draft_id: the blocked answer's id creates once.
    const allowed = await create(fetchMock, { contact_id: "c1", workflow: "Retail", confirm: true, draft_id: blocked.draft_id, allow_duplicate: true });
    expect(allowed.status).toBe("created");
    expect(POSTS(fetchMock)).toHaveLength(1);
  });

  it("refuses confirm=true without a draft_id before any request", async () => {
    const fetchMock = provider();
    await expect(create(fetchMock, { contact_id: "c1", workflow: "Retail", confirm: true })).rejects.toThrow(/needs the draft_id.*No record was created/);
    await expect(create(fetchMock, { contact_id: "c1", workflow: "Retail", confirm: true, allow_duplicate: true })).rejects.toThrow(/needs the draft_id/);
    await expect(create(fetchMock, { contact_id: "c1", workflow: "Retail", confirm: true, draft_id: "D12345678" })).rejects.toThrow(/draft_id/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("blocks with a new draft when a field changed since the approved draft", async () => {
    const fetchMock = provider();
    const draft = await create(fetchMock, { contact_id: "c1", workflow: "Retail" });
    const changed = await create(fetchMock, { contact_id: "c1", workflow: "Insurance", confirm: true, draft_id: draft.draft_id });
    expect(changed.status).toBe("blocked_changed_since_draft");
    expect(changed.job).toMatchObject({ record_type_name: "Insurance" });
    expect(changed.draft_id).toMatch(/^d[0-9a-f]{8}_[0-9a-f]{32}$/);
    expect(changed.draft_id).not.toBe(draft.draft_id);
    expect(changed.next_step).toContain("This call sent no write. Check JobNimbus for a previous attempt.");
    expect(POSTS(fetchMock)).toHaveLength(0);
    const created = await create(fetchMock, { contact_id: "c1", workflow: "Insurance", confirm: true, draft_id: changed.draft_id });
    expect(created.status).toBe("created");
    expect(POSTS(fetchMock)).toHaveLength(1);
  });

  it("blocks with a new draft when a same-address job appeared since the approved draft, even with allow_duplicate", async () => {
    const draft = await create(provider(), { contact_id: "c1", workflow: "Retail", name: "Main roof" });
    expect(draft.possible_duplicates).toEqual([]);
    const later = provider({ jobs: [{ jnid: "j5", name: "Other", address_line1: "7 Juniper Place", is_active: true, primary: { id: "c1" } }] });
    const blocked = await create(later, { contact_id: "c1", workflow: "Retail", name: "Main roof", confirm: true, draft_id: draft.draft_id, allow_duplicate: true });
    expect(blocked.status).toBe("blocked_changed_since_draft");
    expect(blocked.possible_duplicates?.[0]).toMatchObject({ jnid: "j5" });
    expect(blocked.draft_id).not.toBe(draft.draft_id);
    expect(POSTS(later)).toHaveLength(0);
  });

  const LOOKUPS = (fetchMock: ReturnType<typeof vi.fn>) => fetchMock.mock.calls.filter((call) => new URL(String(call[0])).pathname.endsWith("/jobs") && (call[1] as RequestInit | undefined)?.method !== "POST");

  it.each([503, 400])("refuses a confirm whose duplicate check fails (HTTP %i), even with allow_duplicate; the same confirm creates once the check works", async (status) => {
    const input = { contact_id: "c1", workflow: "Retail" };
    const draft = await create(provider(), input);
    for (const allow_duplicate of [false, true]) {
      const failing = provider({ lookupStatus: status });
      const blocked = await create(failing, { ...input, confirm: true, draft_id: draft.draft_id, allow_duplicate }) as Outcome & { duplicate_check_complete?: boolean };
      expect(blocked).toMatchObject({ status: "blocked_duplicate_check_incomplete", duplicate_check_complete: false, draft_id: draft.draft_id });
      expect(blocked.next_step).toBe("This call sent no write because the duplicate check could not finish. Check JobNimbus for a previous attempt before considering another confirmation. Do not retry automatically.");
      expect(POSTS(failing)).toHaveLength(0);
      expect(LOOKUPS(failing)).toHaveLength(status === 503 ? 2 : 1);
    }
    const ok = provider();
    const created = await create(ok, { ...input, confirm: true, draft_id: draft.draft_id });
    expect(created.status).toBe("created");
    expect(POSTS(ok)).toHaveLength(1);
  });

  it("refuses an incomplete check before comparing draft_ids, so a job that could not be read never gives a changed draft", async () => {
    const existing = { jnid: "j1", name: "Other", address_line1: "7 Juniper Place", is_active: true, primary: { id: "c1" } };
    const input = { contact_id: "c1", workflow: "Retail", name: "Main roof" };
    const draft = await create(provider({ jobs: [existing] }), input);
    expect(draft.possible_duplicates).toHaveLength(1);
    const failing = provider({ lookupStatus: 503 });
    const blocked = await create(failing, { ...input, confirm: true, draft_id: draft.draft_id, allow_duplicate: true });
    expect(blocked.status).toBe("blocked_duplicate_check_incomplete");
    expect(POSTS(failing)).toHaveLength(0);
  });

  it("still drafts when the duplicate check cannot finish, and says the confirm will be refused", async () => {
    const failing = provider({ lookupStatus: 503 });
    const draft = await create(failing, { contact_id: "c1", workflow: "Retail" }) as Outcome & { duplicate_check_complete?: boolean };
    expect(draft.status).toBe("draft_not_created");
    expect(draft.duplicate_check_complete).toBe(false);
    expect(draft.next_step).toContain("a confirm will be refused until it completes");
    expect(POSTS(failing)).toHaveLength(0);
  });

  it("sends the sales rep and warns if JobNimbus does not echo it", async () => {
    const fetchMock = provider({ created: { jnid: "new-job", type: "job", name: "x" } });
    const result = await draftThenConfirm(fetchMock, { contact_id: "c1", workflow: "Insurance", sales_rep_id: "rep1" });
    const body = JSON.parse(String(fetchMock.mock.calls.find((call) => call[1]?.method === "POST")![1]!.body));
    expect(body).toMatchObject({ sales_rep: "rep1", owners: [{ id: "rep1" }], status_name: "Lead" });
    expect(result.warnings.join(" ")).toContain("did not confirm the sales rep");
  });

  it("rejects unknown contact, workflow, status, source or inactive rep before any write", async () => {
    const fetchMock = provider();
    const confirm = { confirm: true, draft_id: "d00000000" };
    await expect(create(fetchMock, { contact_id: "nope", workflow: "Retail", ...confirm })).rejects.toThrow();
    await expect(create(fetchMock, { contact_id: "c1", workflow: "Roofing", ...confirm })).rejects.toThrow(/Retail, Insurance/);
    await expect(create(fetchMock, { contact_id: "c1", workflow: "Retail", status_name: "Done", ...confirm })).rejects.toThrow(/Lead, Estimate Sent, Signed Contract/);
    await expect(create(fetchMock, { contact_id: "c1", workflow: "Retail", source_name: "TV", ...confirm })).rejects.toThrow(/Referral/);
    await expect(create(fetchMock, { contact_id: "c1", workflow: "Retail", sales_rep_id: "old", ...confirm })).rejects.toThrow(/active/);
    await expect(create(provider({ contact: { ...CONTACT, address_line1: "" } }), { contact_id: "c1", workflow: "Retail", ...confirm })).rejects.toThrow(/no address/);
    expect(fetchMock.mock.calls.some((call) => call[1]?.method === "POST")).toBe(false);
  });

  const JOB_INPUT = { contact_id: "c1", workflow: "Retail" };
  const sameAddressJob = (jnid: unknown, extra: Record<string, unknown> = {}) => ({
    jnid, name: "7 Juniper Place", address_line1: "7 Juniper Place", city: "Cedar Ridge",
    record_type_name: "Retail", status_name: "Lead", is_active: true, primary: { id: "c1", name: "Betty Ann Lambert" }, ...extra,
  });
  const twelveJobs = (ids = Array.from({ length: 12 }, (_, i) => `j${String(i + 1).padStart(2, "0")}`)) =>
    ids.map((id) => sameAddressJob(id, { number: id }));
  const UNUSABLE_JOB_ROWS: [string, unknown][] = [
    ["missing", { name: "7 Juniper Place", address_line1: "7 Juniper Place", is_active: true }],
    ["null", sameAddressJob(null)],
    ["empty", sameAddressJob("")],
    ["blank", sameAddressJob("   ")],
    ["padded", sameAddressJob(" j1 ")],
    ["number", sameAddressJob(12)],
    ["invalid characters", sameAddressJob("j/1")],
    ["65 characters", sameAddressJob("a".repeat(65))],
    ["not an object", "not-a-row"],
  ];

  it.each(UNUSABLE_JOB_ROWS)("blocks a confirm when a returned job has an unusable ID (%s), even with allow_duplicate", async (_label, row) => {
    const draft = await create(provider(), JOB_INPUT);
    expect(draft.status).toBe("draft_not_created");
    expect(draft.draft_id).toMatch(/^d[0-9a-f]{8}_[0-9a-f]{32}$/);
    const failing = provider({ jobs: [row] });
    const blocked = await create(failing, { ...JOB_INPUT, confirm: true, draft_id: draft.draft_id, allow_duplicate: true });
    expect(blocked.status).toBe("blocked_duplicate_check_incomplete");
    expect(blocked.duplicate_check_complete).toBe(false);
    expect(POSTS(failing)).toHaveLength(0);
  });

  it("keeps a readable match when an unusable job ID sits beside it, and still blocks the confirm", async () => {
    const draft = await create(provider(), JOB_INPUT);
    const failing = provider({ jobs: [sameAddressJob("j1"), sameAddressJob(null)] });
    const blocked = await create(failing, { ...JOB_INPUT, confirm: true, draft_id: draft.draft_id, allow_duplicate: true });
    expect(blocked.status).toBe("blocked_duplicate_check_incomplete");
    expect(blocked.duplicate_check_complete).toBe(false);
    expect(blocked.possible_duplicates).toEqual([expect.objectContaining({ jnid: "j1" })]);
    expect(POSTS(failing)).toHaveLength(0);
  });

  it("lists all 12 same-address jobs on a complete draft", async () => {
    const draft = await create(provider({ jobs: twelveJobs() }), JOB_INPUT);
    expect(draft.status).toBe("draft_not_created");
    expect(draft.duplicate_check_complete).toBe(true);
    expect(draft.possible_duplicates).toHaveLength(12);
    expect(draft.possible_duplicates?.map((row) => row.jnid).sort()).toEqual(twelveJobs().map((row) => row.jnid).sort());
  });

  it.each([
    ["a 13th match appears", twelveJobs([...Array.from({ length: 12 }, (_, i) => `j${String(i + 1).padStart(2, "0")}`), "j13"])],
    ["the 12th disappears", twelveJobs(Array.from({ length: 11 }, (_, i) => `j${String(i + 1).padStart(2, "0")}`))],
    ["the 12th is replaced", twelveJobs([...Array.from({ length: 11 }, (_, i) => `j${String(i + 1).padStart(2, "0")}`), "j99"])],
  ])("blocks a confirm when %s after a 12-job draft, even with allow_duplicate", async (_label, laterJobs) => {
    const draft = await create(provider({ jobs: twelveJobs() }), JOB_INPUT);
    expect(draft.possible_duplicates).toHaveLength(12);
    const later = provider({ jobs: [...laterJobs] });
    const blocked = await create(later, { ...JOB_INPUT, confirm: true, draft_id: draft.draft_id, allow_duplicate: true });
    expect(blocked.status).toBe("blocked_changed_since_draft");
    expect(blocked.draft_id).toMatch(/^d[0-9a-f]{8}_[0-9a-f]{32}$/);
    expect(blocked.draft_id).not.toBe(draft.draft_id);
    expect(POSTS(later)).toHaveLength(0);
  });

  it("creates once when 12 unchanged jobs return in a different order, and refuses a replay", async () => {
    const jobs = twelveJobs();
    const draft = await create(provider({ jobs }), JOB_INPUT);
    expect(draft.possible_duplicates).toHaveLength(12);
    const later = provider({ jobs: [...jobs].reverse() });
    const created = await create(later, { ...JOB_INPUT, confirm: true, draft_id: draft.draft_id, allow_duplicate: true });
    expect(created.status).toBe("created");
    expect(POSTS(later)).toHaveLength(1);
    await expect(create(later, { ...JOB_INPUT, confirm: true, draft_id: draft.draft_id, allow_duplicate: true })).rejects.toThrow(/already used/);
    expect(POSTS(later)).toHaveLength(1);
  });

  it("blocks a confirm when the job page has more rows than requested", async () => {
    const draft = await create(provider(), JOB_INPUT);
    const oversized = provider({ jobs: twelveJobs(Array.from({ length: 21 }, (_, i) => `j${String(i + 1).padStart(2, "0")}`)) });
    const blocked = await create(oversized, { ...JOB_INPUT, confirm: true, draft_id: draft.draft_id, allow_duplicate: true });
    expect(blocked.status).toBe("blocked_duplicate_check_incomplete");
    expect(blocked.duplicate_check_complete).toBe(false);
    expect(POSTS(oversized)).toHaveLength(0);
  });
});

describe("job create duplicate addresses written another way", () => {
  type JobRow = Record<string, unknown>;
  const jobAt = (jnid: string, address: string, extra: JobRow = {}): JobRow => ({
    jnid, name: extra.name ?? address, address_line1: address, city: "Cedar Ridge",
    record_type_name: "Retail", status_name: "Lead", is_active: true, date_created: extra.date_created ?? 1,
    primary: { id: "other", name: "Other Client" }, ...extra,
  });

  function wildcardMatch(pattern: string, value: string): boolean {
    const source = [...pattern].map((char) => (char === "*" ? "[\\s\\S]*" : char.replace(/[\\^$.|+()[\]{}]/g, "\\$&"))).join("");
    return new RegExp(`^${source}$`, "i").test(value);
  }
  function phrase(value: string) { return value.trim().toLowerCase().replace(/\s+/g, " "); }

  /** Applies is_active, wildcards, match_phrase, sort and paging the way JobNimbus does. */
  function filteringProvider(jobs: JobRow[], options: { count?: number | null; cut?: boolean; maxPageSize?: number } = {}) {
    return vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      if (init?.method === "POST") return json({ jnid: "new-job", type: "job", ...JSON.parse(String(init.body)) });
      if (url.pathname.endsWith("/contacts/c1")) return json(CONTACT);
      if (url.pathname.endsWith("/account/settings")) return json(SETTINGS);
      if (url.pathname.endsWith("/account/users")) return json(USERS);
      if (!url.pathname.endsWith("/jobs")) return json({}, 404);
      const filter = JSON.parse(url.searchParams.get("filter")!) as { must?: Record<string, Record<string, string>>[] };
      const must = filter.must ?? [];
      let rows = jobs.filter((row) => must.every((clause) => {
        if (clause.term && "is_active" in clause.term) return row.is_active === clause.term.is_active;
        if (clause.wildcard) {
          const [field, pattern] = Object.entries(clause.wildcard)[0]!;
          return typeof row[field] === "string" && wildcardMatch(pattern, row[field] as string);
        }
        if (clause.match_phrase) {
          const [field, text] = Object.entries(clause.match_phrase)[0]!;
          return typeof row[field] === "string" && phrase(row[field] as string) === phrase(text);
        }
        return true;
      }));
      const sortField = url.searchParams.get("sort_field") ?? "date_updated";
      const direction = url.searchParams.get("sort_direction") === "desc" ? -1 : 1;
      rows = [...rows].sort((a, b) => direction * (Number(a[sortField] ?? 0) - Number(b[sortField] ?? 0)));
      const from = Number(url.searchParams.get("from") ?? 0);
      const size = Number(url.searchParams.get("size"));
      let page = rows.slice(from, from + size);
      if (options.cut && page.length > 0) page = page.slice(0, Math.max(0, page.length - 1));
      const count = options.count === undefined ? rows.length : options.count;
      return json(count === null ? { results: page } : { count, results: page });
    });
  }

  const createSized = (fetchMock: typeof fetch, input: Record<string, unknown>, maxPageSize = 100) =>
    new JobNimbusClient({ ...config, maxPageSize }, fetchMock, { sleep: async () => undefined }, confirmations).createJob(input as never) as Promise<Outcome>;

  it.each([
    ["5 Fox Run Road", "5 Fox Run Rd"],
    ["5 Fox Run Rd.", "5 Fox Run Road"],
    ["5 FOX RUN ROAD", "5 Fox Run Rd"],
  ])("lists a job at %s when the draft address is %s", async (existing, draftAddress) => {
    const fetchMock = filteringProvider([jobAt("j-spell", existing)]);
    const draft = await createSized(fetchMock, { contact_id: "c1", workflow: "Retail", name: "Main roof", address_line1: draftAddress, city: "Cedar Ridge", state_text: "OH", zip: "00128" });
    expect(draft.possible_duplicates).toEqual([expect.objectContaining({ jnid: "j-spell", matched_on: ["address"] })]);
    expect(draft.duplicate_check_complete).toBe(true);
  });

  it.each([["6 Fox Run Rd"], ["5 Wolf Run Rd"]])("does not treat %s as a duplicate of 5 Fox Run Rd", async (existing) => {
    const fetchMock = filteringProvider([jobAt("j-other", existing)]);
    const draft = await createSized(fetchMock, { contact_id: "c1", workflow: "Retail", name: "Main roof", address_line1: "5 Fox Run Rd", city: "Cedar Ridge", state_text: "OH", zip: "00128" });
    expect(draft.possible_duplicates).toEqual([]);
    expect(draft.duplicate_check_complete).toBe(true);
  });

  it("finds 12 N Rd when the draft is 12 North Road, against a provider that applies the wildcard filter", async () => {
    const fetchMock = filteringProvider([jobAt("j-north", "12 N Rd"), jobAt("j-far", "99 Other Street")]);
    const draft = await createSized(fetchMock, { contact_id: "c1", workflow: "Retail", name: "Main roof", address_line1: "12 North Road", city: "Cedar Ridge", state_text: "OH", zip: "00128" });
    expect(draft.possible_duplicates).toEqual([expect.objectContaining({ jnid: "j-north" })]);
    const addressCall = fetchMock.mock.calls.find((call) => {
      const url = new URL(String(call[0]));
      return url.pathname.endsWith("/jobs") && (call[1] as RequestInit | undefined)?.method !== "POST" && url.searchParams.get("filter")!.includes("wildcard");
    });
    expect(addressCall).toBeDefined();
    const values = (JSON.parse(new URL(String(addressCall![0])).searchParams.get("filter")!).must as { wildcard?: { address_line1: string } }[])
      .flatMap((clause) => clause.wildcard ? [clause.wildcard.address_line1] : []);
    expect(values).toEqual(expect.arrayContaining(["*12*", "*n*", "*r*"]));
    expect(values.every((pattern) => wildcardMatch(pattern, "12 N Rd"))).toBe(true);
  });

  it("does not block when unrelated rows span more than one page, and finds a duplicate on the second page", async () => {
    const others = Array.from({ length: 10 }, (_, i) => jobAt(`j-other-${i}`, `15 Fox Run Rd Unit ${i + 1}`, { date_created: i + 1 }));
    const input = { contact_id: "c1", workflow: "Retail", name: "Main roof", address_line1: "5 Fox Run Rd", city: "Cedar Ridge", state_text: "OH", zip: "00128" };
    const unrelated = filteringProvider(others);
    const draft = await createSized(unrelated, input, 10);
    expect(draft.possible_duplicates).toEqual([]);
    expect(draft.duplicate_check_complete).toBe(true);
    const created = await createSized(unrelated, { ...input, confirm: true, draft_id: draft.draft_id }, 10);
    expect(created.status).toBe("created");

    const withDuplicate = filteringProvider([...others, jobAt("j-dup", "5 Fox Run Road", { date_created: 20 })]);
    const found = await createSized(withDuplicate, input, 10);
    expect(found.possible_duplicates).toEqual([expect.objectContaining({ jnid: "j-dup" })]);
    expect(found.duplicate_check_complete).toBe(true);
  });

  it.each([
    ["a cut page", { cut: true }, 100, [jobAt("j-dup", "5 Fox Run Road")]],
    ["the page limit", {}, 2, Array.from({ length: 21 }, (_, i) => jobAt(`j-other-${i}`, `15 Fox Run Rd Unit ${i + 1}`, { date_created: i + 1 }))],
  ] as const)("blocks a confirm after %s, even with allow_duplicate, and sends no POST", async (_label, options, maxPageSize, jobs) => {
    const input = { contact_id: "c1", workflow: "Retail", name: "Main roof", address_line1: "5 Fox Run Rd", city: "Cedar Ridge", state_text: "OH", zip: "00128" };
    const draft = await createSized(filteringProvider([]), input, maxPageSize);
    const failing = filteringProvider([...jobs], options);
    const blocked = await createSized(failing, { ...input, confirm: true, draft_id: draft.draft_id, allow_duplicate: true }, maxPageSize);
    expect(blocked.status).toBe("blocked_duplicate_check_incomplete");
    expect(POSTS(failing)).toHaveLength(0);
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
          if (query.startsWith("INSERT")) this.rows.push({ target_id: null, ...insertedRow(query, values).row });
          else Object.assign(this.rows.find((row) => row.id === values[3]) ?? {}, { outcome: values[1] });
          return { success: true, meta: { changes: 1 } };
        },
      }),
    };
  }
}
const rpc = (args: Record<string, unknown>) => new Request("https://mcp.example/mcp", {
  method: "POST",
  headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "jobnimbus_create_job", arguments: args } }),
});

describe("remote create job audit", () => {
  const env = (audit: MemoryAudit): McpHandlerEnv => ({ JOBNIMBUS_API_KEY: "k", USER_ROLES: JSON.stringify({ "ops@summit-roofing.example": "ops" }), AUDIT_DB: audit });
  type RpcBody = { result: { isError?: boolean; content: { text: string }[] } };

  it("audits only the confirmed create, with the contact as target", async () => {
    const audit = new MemoryAudit();
    const fetchMock = provider();
    const draftResponse = await handleMcpRequest(rpc({ contact_id: "c1", workflow: "Retail" }), env(audit), "ops@summit-roofing.example", fetchMock);
    const draft = JSON.parse(((await draftResponse.json()) as RpcBody).result.content[0]!.text) as Outcome;
    expect(draft.draft_id).toMatch(/^d[0-9a-f]{8}_[0-9a-f]{32}$/);
    expect(audit.rows).toHaveLength(0);
    const response = await handleMcpRequest(rpc({ contact_id: "c1", workflow: "Retail", confirm: true, draft_id: draft.draft_id }), env(audit), "ops@summit-roofing.example", fetchMock);
    const body = (await response.json()) as RpcBody;
    expect(body.result.isError).toBeFalsy();
    expect(body.result.content[0]!.text).toContain("\"status\":\"created\"");
    expect(POSTS(fetchMock)).toHaveLength(1);
    expect(audit.rows).toEqual([expect.objectContaining({ email: "ops@summit-roofing.example", action: "create_job", target_id: "c1", outcome: "ok" })]);
  });

  it("refuses a confirm over the per-person write limit before any request; the same draft creates once the limit allows", async () => {
    const audit = new MemoryAudit();
    const write = { full: true, keys: [] as string[], async limit({ key }: { key: string }) { write.keys.push(key); return { success: !write.full }; } };
    const limited = { ...env(audit), WRITE_LIMITER: write };
    const fetchMock = provider();
    const draft = JSON.parse(((await (await handleMcpRequest(rpc({ contact_id: "c1", workflow: "Retail" }), limited, "ops@summit-roofing.example", fetchMock)).json()) as RpcBody).result.content[0]!.text) as Outcome;
    expect(draft.draft_id).toMatch(/^d[0-9a-f]{8}_[0-9a-f]{32}$/);
    // The draft is a read: the write limit was not asked.
    expect(write.keys).toEqual([]);
    const before = fetchMock.mock.calls.length;
    const refused = (await (await handleMcpRequest(rpc({ contact_id: "c1", workflow: "Retail", confirm: true, draft_id: draft.draft_id }), limited, "ops@summit-roofing.example", fetchMock)).json()) as RpcBody;
    expect(refused.result.isError).toBe(true);
    expect(refused.result.content[0]!.text).toMatch(/^Per-person limit reached: at most 20 writes .*The draft was not used/);
    expect(fetchMock.mock.calls.length).toBe(before);
    expect(audit.rows).toEqual([expect.objectContaining({ action: "rate_limited", outcome: "failed", detail: "write" })]);
    write.full = false;
    const created = (await (await handleMcpRequest(rpc({ contact_id: "c1", workflow: "Retail", confirm: true, draft_id: draft.draft_id }), limited, "ops@summit-roofing.example", fetchMock)).json()) as RpcBody;
    expect(created.result.content[0]!.text).toContain("\"status\":\"created\"");
    expect(POSTS(fetchMock)).toHaveLength(1);
    expect(audit.rows.map((row) => [row.action, row.outcome])).toEqual([["rate_limited", "failed"], ["create_job", "ok"]]);
  });

  it("refuses confirm=true without a draft_id: an error, no request and no audit row", async () => {
    const audit = new MemoryAudit();
    const fetchMock = provider();
    const response = await handleMcpRequest(rpc({ contact_id: "c1", workflow: "Retail", confirm: true }), env(audit), "ops@summit-roofing.example", fetchMock);
    const body = (await response.json()) as RpcBody;
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0]!.text).toContain("No record was created");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(audit.rows).toHaveLength(0);
  });

  it.each([503, 400])("writes no audit row and sends no POST when the confirm's duplicate check fails (HTTP %i), then creates once with one row", async (status) => {
    const audit = new MemoryAudit();
    const input = { contact_id: "c1", workflow: "Retail" };
    const draft = JSON.parse(((await (await handleMcpRequest(rpc(input), env(audit), "ops@summit-roofing.example", provider())).json()) as RpcBody).result.content[0]!.text) as Outcome;
    const failing = provider({ lookupStatus: status });
    const body = (await (await handleMcpRequest(rpc({ ...input, confirm: true, draft_id: draft.draft_id, allow_duplicate: true }), env(audit), "ops@summit-roofing.example", failing)).json()) as RpcBody;
    expect(body.result.isError).toBeFalsy();
    expect(body.result.content[0]!.text).toContain("\"status\":\"blocked_duplicate_check_incomplete\"");
    expect(POSTS(failing)).toHaveLength(0);
    expect(audit.rows).toHaveLength(0);
    const ok = provider();
    const created = (await (await handleMcpRequest(rpc({ ...input, confirm: true, draft_id: draft.draft_id }), env(audit), "ops@summit-roofing.example", ok)).json()) as RpcBody;
    expect(created.result.content[0]!.text).toContain("\"status\":\"created\"");
    expect(POSTS(ok)).toHaveLength(1);
    expect(audit.rows).toEqual([expect.objectContaining({ action: "create_job", target_id: "c1", outcome: "ok" })]);
  });

  it("writes no audit row when the draft changed since approval", async () => {
    const audit = new MemoryAudit();
    const fetchMock = provider();
    const response = await handleMcpRequest(rpc({ contact_id: "c1", workflow: "Retail", confirm: true, draft_id: "d00000000" }), env(audit), "ops@summit-roofing.example", fetchMock);
    const body = (await response.json()) as RpcBody;
    expect(body.result.content[0]!.text).toContain("blocked_changed_since_draft");
    expect(POSTS(fetchMock)).toHaveLength(0);
    expect(audit.rows).toHaveLength(0);
  });
});
