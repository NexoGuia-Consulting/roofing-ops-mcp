import { MemoryConfirmations } from "./support/memory-confirmations.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { loadConfig, type AppConfig } from "../src/config.js";
import { JobNimbusClient } from "../src/jobnimbus/client.js";
import { nextDisplayName, otherDisplayText, unconfirmedContactFields } from "../src/jobnimbus/contact-rename.js";
import { safeJobNimbusErrorMessage } from "../src/jobnimbus/errors.js";
import { clearSharedSettingsCaches } from "../src/jobnimbus/settings.js";
import { FINANCE_READ_TOOLS, OPS_WRITE_TOOLS, READONLY_TOOLS } from "../src/mcp/permissions.js";
import { AuditingJobNimbusClient, type AuditStore } from "../src/remote/audit.js";
import { createServer } from "../src/server.js";

// Invented data only. Rename a job (name) and a contact (first_name, last_name, company) through jobnimbus_update_job.
const config: AppConfig = loadConfig({ JOBNIMBUS_API_KEY: "contact-rename-test-secret" });

type Row = Record<string, unknown>;
const baseContact: Row = {
  jnid: "c-1", number: "9042", is_active: true, display_name: "Martn Hail (web form)",
  first_name: "Martn", last_name: "Hail", company: "", record_type_name: "Customer", status_name: "Active",
};
const baseJob: Row = {
  jnid: "job-1", number: "1001", name: "18 Harbor Lane", record_type_name: "Retail", status_name: "Lead", is_active: true,
  sales_rep: "rep-old", source: 1, source_name: "Website", description: "Old text", owners: [{ id: "rep-old" }],
  address_line1: "18 Harbor Lane", primary: { id: "c-1", name: "Martn Hail (web form)" },
};

type Call = { method: string; path: string; filter: Row | null; body: Row | undefined };
interface Options {
  contact?: Row;
  job?: Row;
  /** Active contacts the display name check finds (besides the contact itself). */
  sameNameContacts?: Row[];
  sameNameContactsCount?: number;
  sameNameContactsStatus?: number;
  /** Active jobs of the contact as client. */
  clientJobs?: Row[];
  clientJobsCount?: number;
  clientJobsStatus?: number;
  /** Active jobs the job name check finds. */
  sameNameJobs?: Row[];
  sameNameJobsCount?: number;
  sameNameJobsStatus?: number;
  /** Extra rows added to every list page, past the requested size (an oversized page). */
  oversize?: boolean;
  putStatus?: number;
  readBackStatus?: number;
  afterPut?: (saved: Row) => Row;
}

const page = (rows: Row[], count = rows.length, oversize = false) => {
  const results = oversize ? [...rows, ...Array.from({ length: 60 }, (_, i) => ({ jnid: `extra-${i}`, is_active: true }))] : rows;
  return new Response(JSON.stringify({ count: oversize ? results.length : count, results }));
};

function provider(options: Options = {}) {
  const calls: Call[] = [];
  let contact: Row = { ...(options.contact ?? baseContact) };
  let job: Row = { ...(options.job ?? baseJob) };
  let put = false;
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    const u = new URL(String(url));
    const path = u.pathname.replace("/api1/", "");
    const method = init?.method ?? "GET";
    const filterText = u.searchParams.get("filter");
    const filter = filterText ? JSON.parse(filterText) as Row : null;
    const body = init?.body ? JSON.parse(String(init.body)) as Row : undefined;
    calls.push({ method, path, filter, body });
    const text = JSON.stringify(filter);
    if (method === "GET" && path === "contacts") {
      if (options.sameNameContactsStatus) return new Response("{}", { status: options.sameNameContactsStatus });
      const rows = [contact, ...(options.sameNameContacts ?? [])];
      return page(rows, options.sameNameContactsCount ?? rows.length, options.oversize);
    }
    if (method === "GET" && path === "jobs" && text.includes("primary.id")) {
      if (options.clientJobsStatus) return new Response("{}", { status: options.clientJobsStatus });
      const rows = options.clientJobs ?? [{ jnid: "job-1", number: "1001", name: "18 Harbor Lane", is_active: true, primary: { id: "c-1" } }];
      return page(rows, options.clientJobsCount ?? rows.length, options.oversize);
    }
    if (method === "GET" && path === "jobs" && text.includes("match_phrase")) {
      if (options.sameNameJobsStatus) return new Response("{}", { status: options.sameNameJobsStatus });
      const rows = options.sameNameJobs ?? [];
      return page(rows, options.sameNameJobsCount ?? rows.length, options.oversize);
    }
    if (method === "GET" && path === "contacts/c-1") {
      if (put && options.readBackStatus) return new Response("{}", { status: options.readBackStatus });
      return new Response(JSON.stringify(put && options.afterPut ? options.afterPut(contact) : contact));
    }
    if (method === "GET" && path === "jobs/job-1") {
      if (put && options.readBackStatus) return new Response("{}", { status: options.readBackStatus });
      return new Response(JSON.stringify(put && options.afterPut ? options.afterPut(job) : job));
    }
    if (method === "GET" && (path === "jobs/c-1" || path === "contacts/job-1" || path.endsWith("/nobody"))) return new Response("{}", { status: 404 });
    if (method === "PUT" && (path === "contacts/c-1" || path === "jobs/job-1")) {
      if (options.putStatus) return new Response("{}", { status: options.putStatus });
      put = true;
      if (path === "contacts/c-1") { contact = { ...contact, ...body }; return new Response(JSON.stringify(contact)); }
      job = { ...job, ...body };
      return new Response(JSON.stringify(job));
    }
    throw new Error(`Unexpected ${method} ${path}`);
  });
  return {
    fetchMock, calls,
    writes: () => calls.filter((c) => c.method !== "GET"),
    setContact: (next: Row) => { contact = next; },
    setJob: (next: Row) => { job = next; },
  };
}

class MemoryAudit implements AuditStore {
  private confirmations = new MemoryConfirmations();
  rows: Row[] = [];
  prepare(query: string) {
    return {
      bind: (...values: unknown[]) => ({
        first: async () => null,
        run: async () => {
          if (query.includes("jobnimbus_confirmations")) return this.confirmations.run(query, values);
          if (query.startsWith("INSERT")) this.rows.push({ id: values[0], action: values[3], target_id: values[4], outcome: "pending" });
          else Object.assign(this.rows.find((row) => row.id === values[3]) ?? {}, { outcome: values[1] });
          return { success: true, meta: { changes: 1 } };
        },
      }),
    };
  }
}

beforeEach(() => clearSharedSettingsCaches());

const client = (p: ReturnType<typeof provider>) => new JobNimbusClient(config, p.fetchMock);
async function draftAndConfirm(c: JobNimbusClient, input: Row) {
  const draft = await c.updateJob(input as never) as { draft_id: string };
  return c.updateJob({ ...input, confirm: true, draft_id: draft.draft_id } as never) as Promise<Row>;
}

describe("contact rename draft", () => {
  it("shows each change with from and to, the new display name and the lost text, and sends nothing", async () => {
    const p = provider();
    const result = await client(p).updateJob({ jnid: "c-1", first_name: "Martin", last_name: "Hale" }) as Row;
    expect(p.writes()).toHaveLength(0);
    expect(result).toMatchObject({
      status: "draft_not_sent",
      contact: { jnid: "c-1", number: "9042", name: "Martn Hail (web form)" },
      changes: [
        { field: "first_name", from: "Martn", to: "Martin" },
        { field: "last_name", from: "Hail", to: "Hale" },
        { field: "display_name", from: "Martn Hail (web form)", to: "Martin Hale" },
      ],
    });
    expect(result.draft_id).toMatch(/^d[0-9a-f]{8}_[0-9a-f]{32}$/);
    expect(result.warnings).toContain("The current display name has other text, \"(web form)\", that this change removes.");
    expect(String(result.next_step)).toContain("confirm=true");
  });

  it("returns unchanged and sends nothing when every name already has the value and the display name is First Last", async () => {
    const p = provider({ contact: { ...baseContact, display_name: "Martn Hail" } });
    const result = await client(p).updateJob({ jnid: "c-1", first_name: "Martn", last_name: "Hail", confirm: true, draft_id: "d00000000" }) as Row;
    expect(result).toMatchObject({ status: "unchanged", changes: [] });
    expect(p.writes()).toHaveLength(0);
  });

  it("names already right but the display name has other text: the draft fixes only the display name", async () => {
    // A booking tag left in the display name while the names are already right.
    const contact = { ...baseContact, first_name: "Dana", last_name: "Cole", display_name: "Dana Cole (web booking 12/15)" };
    const p = provider({ contact });
    const c = client(p);
    const draft = await c.updateJob({ jnid: "c-1", first_name: "Dana", last_name: "Cole" }) as Row;
    expect(draft).toMatchObject({ status: "draft_not_sent", changes: [{ field: "display_name", from: "Dana Cole (web booking 12/15)", to: "Dana Cole" }] });
    expect(draft.warnings).toContain("The current display name has other text, \"(web booking 12/15)\", that this change removes.");
    expect(p.writes()).toHaveLength(0);
    const done = await c.updateJob({ jnid: "c-1", first_name: "Dana", last_name: "Cole", confirm: true, draft_id: draft.draft_id as string }) as Row;
    expect(p.writes()).toEqual([{ method: "PUT", path: "contacts/c-1", filter: null, body: { display_name: "Dana Cole" } }]);
    expect(done).toMatchObject({ status: "updated", verified: true });
  });

  it("a company change sent with the stored names sets First Last: a given name always names the contact", async () => {
    const p = provider({ contact: { ...baseContact, first_name: "Dana", last_name: "Cole", company: "Cole LLC", display_name: "Cole LLC" } });
    const draft = await client(p).updateJob({ jnid: "c-1", first_name: "Dana", last_name: "Cole", company: "Cole Holdings" }) as Row;
    expect(draft.changes).toEqual([{ field: "company", from: "Cole LLC", to: "Cole Holdings" }, { field: "display_name", from: "Cole LLC", to: "Dana Cole" }]);
  });

  it("one name given, unchanged, also rebuilds the display name from the stored other name", async () => {
    const p = provider({ contact: { ...baseContact, first_name: "Dana", last_name: "Cole", display_name: "DANA COLE web lead" } });
    const draft = await client(p).updateJob({ jnid: "c-1", last_name: "Cole" }) as Row;
    expect(draft.changes).toEqual([{ field: "display_name", from: "DANA COLE web lead", to: "Dana Cole" }]);
  });

  it("does not touch a job: no job read and no job write", async () => {
    const p = provider();
    await draftAndConfirm(client(p), { jnid: "c-1", last_name: "Hale" });
    expect(p.calls.some((c) => c.path.startsWith("jobs/"))).toBe(false);
    expect(p.writes()).toEqual([expect.objectContaining({ method: "PUT", path: "contacts/c-1" })]);
  });
});

describe("contact rename: the exact PUT body", () => {
  it.each([
    ["first name", { first_name: "Martin" }, { first_name: "Martin", display_name: "Martin Hail" }],
    ["last name", { last_name: "Hale" }, { last_name: "Hale", display_name: "Martn Hale" }],
    ["first and last name", { first_name: "Martin", last_name: "Hale" }, { first_name: "Martin", last_name: "Hale", display_name: "Martin Hale" }],
    ["a company only, display name not the company", { company: "Hale Holdings" }, { company: "Hale Holdings" }],
  ])("%s", async (_label, input, body) => {
    const p = provider();
    const result = await draftAndConfirm(client(p), { jnid: "c-1", ...input });
    expect(p.writes()).toEqual([{ method: "PUT", path: "contacts/c-1", filter: null, body }]);
    expect(result).toMatchObject({ status: "updated", verified: true });
  });

  it("a company only, when the display name was the old company: the display name follows it", async () => {
    const p = provider({ contact: { ...baseContact, first_name: "", last_name: "", company: "Hale LLC", display_name: "Hale LLC" } });
    await draftAndConfirm(client(p), { jnid: "c-1", company: "Hale Holdings" });
    expect(p.writes()[0]!.body).toEqual({ company: "Hale Holdings", display_name: "Hale Holdings" });
  });

  it("a company only, when the display name is the person: the display name stays and the draft says so", async () => {
    const p = provider({ contact: { ...baseContact, display_name: "Martn Hail", company: "Hale LLC" } });
    const draft = await client(p).updateJob({ jnid: "c-1", company: "Hale Holdings" }) as Row;
    expect(draft.changes).toEqual([{ field: "company", from: "Hale LLC", to: "Hale Holdings" }]);
    expect(draft.warnings).toContain("The display name stays \"Martn Hail\".");
  });

  it("a first name on a contact named by its company replaces the display name, and warns about the company text", async () => {
    const p = provider({ contact: { ...baseContact, first_name: "", last_name: "", company: "Hale LLC", display_name: "Hale LLC" } });
    const draft = await client(p).updateJob({ jnid: "c-1", first_name: "Martin" }) as Row;
    expect(draft.changes).toContainEqual({ field: "display_name", from: "Hale LLC", to: "Martin" });
    expect(String(draft.warnings)).toContain("\"Hale LLC\"");
  });

  it("no warning about other text when the display name was just the old first and last name", async () => {
    const p = provider({ contact: { ...baseContact, display_name: "Martn Hail" } });
    const draft = await client(p).updateJob({ jnid: "c-1", first_name: "Martin" }) as Row;
    expect(String(draft.warnings)).not.toContain("other text");
  });

  it("the display name rule and the other text, unit cases", () => {
    const current = { first: "Al", last: "Smith", company: "", display: "Alan Al Smith" };
    expect(nextDisplayName(current, { jnid: "x", last_name: "Smyth" })).toBe("Al Smyth");
    // A name given with its stored value still sets the display name to First Last.
    expect(nextDisplayName(current, { jnid: "x", first_name: "Al" })).toBe("Al Smith");
    expect(nextDisplayName(current, { jnid: "x", company: "New Co" })).toBe("Alan Al Smith");
    expect(otherDisplayText("Alan Al Smith", "Al", "Smith")).toBe("Alan");
    expect(otherDisplayText("Smith, Al", "Al", "Smith")).toBe("");
    expect(otherDisplayText("Jo O'Neil - web lead", "Jo", "O'Neil")).toBe("web lead");
    expect(otherDisplayText("", "Jo", "Lee")).toBe("");
  });
});

describe("contact rename and job name: refused before any request", () => {
  it.each([
    ["job and contact fields together", { jnid: "c-1", first_name: "Martin", description: "x" }, "One record per call"],
    ["a job name and a contact name together", { jnid: "c-1", name: "18 Harbor Lane", last_name: "Hale" }, "One record per call"],
    ["description_mode=append with a contact rename", { jnid: "c-1", last_name: "Hale", description_mode: "append" }, "One record per call"],
    ["an empty first name", { jnid: "c-1", first_name: "  " }, "a name cannot be cleared"],
    ["an empty job name", { jnid: "job-1", name: "" }, "a name cannot be cleared"],
    ["a first name over 128 characters", { jnid: "c-1", first_name: "a".repeat(129) }, "Use 1 to 128 characters"],
    ["a company over 256 characters", { jnid: "c-1", company: "a".repeat(257) }, "Use 1 to 256 characters"],
    ["a job name over 256 characters", { jnid: "job-1", name: "a".repeat(257) }, "Use 1 to 256 characters"],
    ["a control character", { jnid: "c-1", last_name: "Ha\u0000le" }, "control characters are not allowed"],
    ["a line break in a name", { jnid: "job-1", name: "18 Harbor\nLane" }, "control characters are not allowed"],
    ["a line separator in a name", { jnid: "c-1", company: "Hale\u2028LLC" }, "control characters are not allowed"],
    ["a C1 control in a name", { jnid: "c-1", company: "Hale\u0085LLC" }, "control characters are not allowed"],
    ["confirm without draft_id", { jnid: "c-1", last_name: "Hale", confirm: true }, "needs the draft_id"],
  ])("%s", async (_label, input, message) => {
    const p = provider();
    await expect(client(p).updateJob(input as never)).rejects.toThrow(message);
    expect(p.calls).toHaveLength(0);
  });

  it("the job fields refuse bad input before any request, without a published pattern", async () => {
    for (const input of [
      { jnid: "job-1", source_name: "Web\u0000site" },
      { jnid: "job-1", description: "bad\u0007text" },
      { jnid: "job-1", custom_fields: { subdivision: "Oak\nHollow" } },
      { jnid: "job-1", custom_fields: { access_code: "12\u0085" } },
      { jnid: "job-1", custom_fields: { shingle_color: "Sla\u2029te" } },
    ]) {
      const p = provider();
      await expect(client(p).updateJob(input as never)).rejects.toThrow(/Control characters.*No write was sent/);
      expect(p.calls).toHaveLength(0);
    }
    // Line breaks and tabs stay allowed in the description.
    const p = provider();
    await expect(client(p).updateJob({ jnid: "job-1", description: "a\n\tb\r\nc" })).resolves.toMatchObject({ status: "draft_not_sent" });
  });
});

describe("the wrong kind of record", () => {
  it("a job's jnid with contact fields names the client's jnid to use", async () => {
    const p = provider();
    const error = await client(p).updateJob({ jnid: "job-1", last_name: "Hale" }).catch((e: unknown) => e);
    expect(safeJobNimbusErrorMessage(error)).toContain("This jnid is a job (number 1001), not a contact");
    expect(safeJobNimbusErrorMessage(error)).toContain("the client's jnid, c-1");
    expect(p.writes()).toHaveLength(0);
  });

  it("a contact's jnid with a job name names the contact's jobs", async () => {
    const p = provider({ clientJobs: [{ jnid: "job-1", number: "1001", name: "18 Harbor Lane", is_active: true, primary: { id: "c-1" } }, { jnid: "job-x", number: "7", name: "Other", is_active: true, primary: { id: "c-other" } }] });
    const error = await client(p).updateJob({ jnid: "c-1", name: "18 Harbor Lane - Repair" }).catch((e: unknown) => e);
    const message = safeJobNimbusErrorMessage(error);
    expect(message).toContain("This jnid is a contact, not a job");
    expect(message).toContain("18 Harbor Lane (number 1001): job-1");
    // A job of another client in the provider's answer is left out (local re-check).
    expect(message).not.toContain("job-x");
    expect(message).toContain("first_name, last_name or company");
    expect(p.writes()).toHaveLength(0);
  });

  it("a contact's jnid with job fields still says what to do when its jobs cannot be read", async () => {
    const p = provider({ clientJobsStatus: 500 });
    const error = await client(p).updateJob({ jnid: "c-1", description: "x" }).catch((e: unknown) => e);
    expect(safeJobNimbusErrorMessage(error)).toContain("This jnid is a contact, not a job");
    expect(p.writes()).toHaveLength(0);
  });

  it("an ID that is neither", async () => {
    for (const input of [{ jnid: "nobody", name: "X" }, { jnid: "nobody", last_name: "X" }]) {
      const p = provider();
      const error = await client(p).updateJob(input).catch((e: unknown) => e);
      expect(safeJobNimbusErrorMessage(error)).toMatch(/No (job or )?contact has this jnid/);
      expect(p.writes()).toHaveLength(0);
    }
  });

  it("an inactive contact is refused", async () => {
    const p = provider({ contact: { ...baseContact, is_active: false } });
    await expect(client(p).updateJob({ jnid: "c-1", last_name: "Hale" })).rejects.toThrow("inactive");
    expect(p.writes()).toHaveLength(0);
  });
});

describe("contact rename: draft_id", () => {
  it("a wrong, old or missing draft_id sends nothing", async () => {
    const p = provider();
    const c = client(p);
    const draft = await c.updateJob({ jnid: "c-1", last_name: "Hale" }) as Row;
    const wrong = await c.updateJob({ jnid: "c-1", last_name: "Hale", confirm: true, draft_id: "d00000000" }) as Row;
    expect(wrong.status).toBe("blocked_changed_since_draft");
    const other = await c.updateJob({ jnid: "c-1", last_name: "Hales", confirm: true, draft_id: draft.draft_id as string }) as Row;
    expect(other.status).toBe("blocked_changed_since_draft");
    p.setContact({ ...baseContact, first_name: "Marty" });
    const old = await c.updateJob({ jnid: "c-1", last_name: "Hale", confirm: true, draft_id: draft.draft_id as string }) as Row;
    expect(old).toMatchObject({ status: "blocked_changed_since_draft", changes: [{ field: "last_name" }, { field: "display_name", to: "Marty Hale" }] });
    await expect(c.updateJob({ jnid: "c-1", last_name: "Hale", confirm: true })).rejects.toThrow("needs the draft_id");
    expect(p.writes()).toHaveLength(0);
  });

  it("a job draft_id does not confirm a contact rename", async () => {
    const p = provider();
    const c = client(p);
    const jobDraft = await c.updateJob({ jnid: "job-1", description: "New" }) as Row;
    const result = await c.updateJob({ jnid: "c-1", last_name: "Hale", confirm: true, draft_id: jobDraft.draft_id as string }) as Row;
    expect(result.status).toBe("blocked_changed_since_draft");
    expect(p.writes()).toHaveLength(0);
  });
});

describe("contact rename: write outcome", () => {
  it("an HTTP 4xx says nothing was changed, with no read-back and no retry", async () => {
    const p = provider({ putStatus: 422 });
    const error = await draftAndConfirm(client(p), { jnid: "c-1", last_name: "Hale" }).catch((e: unknown) => e);
    expect(error).toMatchObject({ writeRejected: true, writeOutcomeUnknown: false });
    expect(safeJobNimbusErrorMessage(error)).toContain("nothing was changed");
    expect(p.writes()).toHaveLength(1);
    expect(p.calls[p.calls.length - 1]!.method).toBe("PUT");
  });

  it.each([500, 502, 408, 429])("HTTP %i is unconfirmed and never repeated", async (status) => {
    const p = provider({ putStatus: status });
    const error = await draftAndConfirm(client(p), { jnid: "c-1", last_name: "Hale" }).catch((e: unknown) => e);
    expect(error).toMatchObject({ writeOutcomeUnknown: true });
    expect(safeJobNimbusErrorMessage(error)).toContain("do not automatically repeat");
    expect(p.writes()).toHaveLength(1);
  });

  it("a timeout is unconfirmed and never repeated", async () => {
    const p = provider();
    const base = p.fetchMock.getMockImplementation()!;
    p.fetchMock.mockImplementation(async (url, init) => {
      if (init?.method === "PUT") throw Object.assign(new Error("aborted"), { name: "AbortError" });
      return base(url, init);
    });
    const error = await draftAndConfirm(client(p), { jnid: "c-1", last_name: "Hale" }).catch((e: unknown) => e);
    expect(error).toMatchObject({ writeOutcomeUnknown: true });
    expect(p.fetchMock.mock.calls.filter((c) => c[1]?.method === "PUT")).toHaveLength(1);
  });

  it("a read-back that differs gives verified false and a warning per field, without retrying", async () => {
    const p = provider({ afterPut: (saved) => ({ ...saved, display_name: "Martn Hail (web form)" }) });
    const result = await draftAndConfirm(client(p), { jnid: "c-1", first_name: "Martin", last_name: "Hale" });
    expect(result).toMatchObject({ status: "updated", verified: false });
    expect(String(result.warnings)).toContain("does not show the new display name");
    expect(String(result.warnings)).not.toContain("new first name");
    expect(p.writes()).toHaveLength(1);
  });

  it("a failed read-back gives verified false", async () => {
    const p = provider({ readBackStatus: 500 });
    const result = await draftAndConfirm(client(p), { jnid: "c-1", last_name: "Hale" });
    expect(result).toMatchObject({ status: "updated", verified: false });
    expect(String(result.warnings)).toContain("could not be read back");
    expect(p.writes()).toHaveLength(1);
  });

  it("unconfirmedContactFields compares trimmed text", () => {
    expect(unconfirmedContactFields({ last_name: "Hale" }, { last_name: " Hale " })).toEqual([]);
    expect(unconfirmedContactFields({ last_name: "Hale", display_name: "M Hale" }, { last_name: "Hale" })).toEqual(["display_name"]);
    expect(unconfirmedContactFields({ last_name: "Hale" }, "not a contact")).toEqual(["last_name"]);
  });
});

describe("contact rename: warnings", () => {
  it("another active contact already has the new display name", async () => {
    const p = provider({ sameNameContacts: [{ jnid: "c-2", number: "5150", display_name: "martin hale", is_active: true }, { jnid: "c-3", number: "77", display_name: "Martin Hale Jr", is_active: true }] });
    const draft = await client(p).updateJob({ jnid: "c-1", first_name: "Martin", last_name: "Hale" }) as Row;
    const text = String(draft.warnings);
    expect(text).toContain("Another active contact already has the display name \"Martin Hale\" (number 5150)");
    expect(text).not.toContain("77");
  });

  it("the contact is the client of several jobs", async () => {
    const p = provider({ clientJobs: [1, 2, 3].map((n) => ({ jnid: `j-${n}`, number: String(n), is_active: true, primary: { id: "c-1" } })) });
    const draft = await client(p).updateJob({ jnid: "c-1", last_name: "Hale" }) as Row;
    expect(draft.warnings).toContain("The contact is the client of 3 active jobs; each shows the new name. Job names do not change.");
  });

  it("one job is not several, and a job of another client is not counted", async () => {
    const p = provider({ clientJobs: [{ jnid: "j-1", is_active: true, primary: { id: "c-1" } }, { jnid: "j-2", is_active: true, primary: { id: "c-9" } }] });
    const draft = await client(p).updateJob({ jnid: "c-1", last_name: "Hale" }) as Row;
    expect(String(draft.warnings)).not.toContain("client of");
  });

  it("a failed or incomplete check is reported, never read as none", async () => {
    const failed = provider({ sameNameContactsStatus: 500, clientJobsStatus: 500 });
    const a = await client(failed).updateJob({ jnid: "c-1", last_name: "Hale" }) as Row;
    expect(a.status).toBe("draft_not_sent");
    expect(a.warnings).toEqual(expect.arrayContaining([
      "It could not be checked whether another active contact already has this display name; search for it before confirming.",
      "The contact's active jobs could not be counted.",
    ]));
    const partial = provider({ sameNameContactsCount: 500, clientJobs: [{ jnid: "j-1", is_active: true, primary: { id: "c-1" } }], clientJobsCount: 80 });
    const b = await client(partial).updateJob({ jnid: "c-1", last_name: "Hale" }) as Row;
    expect(b.warnings).toEqual(expect.arrayContaining([
      "It could not be fully checked whether another active contact already has this display name; search for it before confirming.",
      "The contact is the client of at least 1 active jobs; each shows the new name. Job names do not change.",
    ]));
  });

  it("warning checks run again on confirm and never block it", async () => {
    // HTTP 400, so the read is not retried and each step reads once.
    const p = provider({ sameNameContactsStatus: 400 });
    const result = await draftAndConfirm(client(p), { jnid: "c-1", last_name: "Hale" });
    expect(result).toMatchObject({ status: "updated", verified: true });
    expect(p.calls.filter((c) => c.method === "GET" && c.path === "contacts")).toHaveLength(2);
  });
});

describe("edge cases of names, other text and list reads", () => {
  it("names without Latin letters are not all equal: a company change keeps a person's display name", async () => {
    const current = { first: "\u0418\u0432\u0430\u043d", last: "\u041f\u0435\u0442\u0440\u043e\u0432", company: "\u041e\u041e\u041e \u0420\u043e\u043c\u0430\u0448\u043a\u0430", display: "\u0418\u0432\u0430\u043d \u041f\u0435\u0442\u0440\u043e\u0432" };
    expect(nextDisplayName(current, { jnid: "x", company: "\u041e\u041e\u041e \u041b\u0435\u0442\u043e" })).toBe(current.display);
    expect(nextDisplayName({ first: "\u738b", last: "\u4f1f", company: "\u67d0\u516c\u53f8", display: "\u738b\u4f1f" }, { jnid: "x", company: "\u65b0\u516c\u53f8" })).toBe("\u738b\u4f1f");
    // Same Latin word, different other words: not the same name.
    expect(nextDisplayName({ first: "Ann", last: "Lee", company: "\u0418\u0432\u0430\u043d Smith", display: "\u041f\u0435\u0442\u0440 Smith" }, { jnid: "x", company: "New Co" })).toBe("\u041f\u0435\u0442\u0440 Smith");
    // Still loose on case, accents and punctuation.
    expect(nextDisplayName({ first: "", last: "", company: "Hal\u00e9, LLC", display: "HALE LLC" }, { jnid: "x", company: "Hale Holdings" })).toBe("Hale Holdings");
  });

  it("a non-Latin name is not taken for another contact's or job's name", async () => {
    const other = provider({
      contact: { ...baseContact, first_name: "\u0418\u0432\u0430\u043d", last_name: "\u041f\u0435\u0442\u0440\u043e\u0432", display_name: "\u0418\u0432\u0430\u043d \u041f\u0435\u0442\u0440\u043e\u0432" },
      sameNameContacts: [{ jnid: "c-2", number: "5150", display_name: "\u041e\u043b\u0435\u0433 \u0418\u0432\u0430\u043d\u043e\u0432", is_active: true }],
    });
    const draft = await client(other).updateJob({ jnid: "c-1", last_name: "\u0421\u0438\u0434\u043e\u0440\u043e\u0432" }) as Row;
    expect(String(draft.warnings)).not.toContain("Another active contact");
    const jobs = provider({ sameNameJobs: [{ jnid: "job-2", number: "1002", name: "\u4e1c\u8def 1", is_active: true }] });
    const named = await client(jobs).updateJob({ jnid: "job-1", name: "18 Harbor Lane \u897f\u8def" }) as Row;
    expect(String(named.warnings)).not.toContain("Another active job");
  });

  it("the other text never holds part of the customer's own name or bare punctuation", () => {
    expect(otherDisplayText("Ann-Marie Ann", "Ann", "Ann-Marie")).toBe("");
    expect(otherDisplayText("John (Smith)", "John", "Smith")).toBe("");
    expect(otherDisplayText("O\u2019Brien Pat", "Pat", "O'Brien")).toBe("");
    expect(otherDisplayText("Martn Hail (web form)", "Martn", "Hail")).toBe("(web form)");
  });

  it("an incomplete page in the job name check is reported, never read as none", async () => {
    const p = provider({ sameNameJobs: [{ jnid: "job-3", number: "3", name: "18 Harbor Lane - Repair 2", is_active: true }], sameNameJobsCount: 80 });
    const draft = await client(p).updateJob({ jnid: "job-1", name: "18 Harbor Lane - Repair" }) as Row;
    expect(draft.warnings).toContain("It could not be fully checked whether another active job already has this name; search for it before confirming.");
  });

  it("the contact's own row is not another contact with the same display name", async () => {
    // A case-only fix: the provider returns the contact itself, whose old display name equals the new one ignoring case.
    const p = provider({ contact: { ...baseContact, first_name: "martin", last_name: "hale", display_name: "martin hale" } });
    const draft = await client(p).updateJob({ jnid: "c-1", first_name: "Martin", last_name: "Hale" }) as Row;
    expect(draft.changes).toContainEqual({ field: "display_name", from: "martin hale", to: "Martin Hale" });
    expect(String(draft.warnings)).not.toContain("Another active contact");
  });

  it("inactive rows in each list read are not counted", async () => {
    const contacts = provider({ sameNameContacts: [{ jnid: "c-2", number: "5150", display_name: "Martin Hale", is_active: false }], clientJobs: [1, 2].map((n) => ({ jnid: `j-${n}`, is_active: n === 1, primary: { id: "c-1" } })) });
    const draft = await client(contacts).updateJob({ jnid: "c-1", first_name: "Martin", last_name: "Hale" }) as Row;
    expect(String(draft.warnings)).not.toContain("Another active contact");
    expect(String(draft.warnings)).not.toContain("client of");
    const jobs = provider({ sameNameJobs: [{ jnid: "job-2", number: "1002", name: "18 Harbor Lane - Repair", is_active: false }] });
    const named = await client(jobs).updateJob({ jnid: "job-1", name: "18 Harbor Lane - Repair" }) as Row;
    expect(String(named.warnings)).not.toContain("Another active job");
    // The jobs named in the wrong-record error skip inactive ones too.
    const wrong = provider({ clientJobs: [{ jnid: "job-1", number: "1001", name: "18 Harbor Lane", is_active: false, primary: { id: "c-1" } }] });
    const error = await client(wrong).updateJob({ jnid: "c-1", name: "X" }).catch((e: unknown) => e);
    expect(safeJobNimbusErrorMessage(error)).not.toContain("job-1");
  });

  it("an oversized page in each list read is a failed check, reported", async () => {
    const p = provider({ oversize: true });
    const draft = await client(p).updateJob({ jnid: "c-1", first_name: "Martin", last_name: "Hale" }) as Row;
    expect(draft.warnings).toEqual(expect.arrayContaining([
      "It could not be checked whether another active contact already has this display name; search for it before confirming.",
      "The contact's active jobs could not be counted.",
    ]));
    const named = await client(provider({ oversize: true })).updateJob({ jnid: "job-1", name: "18 Harbor Lane - Repair" }) as Row;
    expect(named.warnings).toContain("It could not be checked whether another active job already has this name; search for it before confirming.");
  });
});

describe("job name", () => {
  it("draft shows from and to and sends nothing; confirm sends only the name and checks it", async () => {
    const p = provider();
    const c = client(p);
    const draft = await c.updateJob({ jnid: "job-1", name: "18 Harbor Ln - Repair" }) as Row;
    expect(draft).toMatchObject({ status: "draft_not_sent", job: { jnid: "job-1", name: "18 Harbor Lane" }, changes: [{ field: "name", from: "18 Harbor Lane", to: "18 Harbor Ln - Repair" }] });
    // The address is in the name (Ln = Lane): no naming warning.
    expect(draft.warnings).toEqual([]);
    expect(p.writes()).toHaveLength(0);
    const done = await c.updateJob({ jnid: "job-1", name: "18 Harbor Ln - Repair", confirm: true, draft_id: draft.draft_id as string }) as Row;
    expect(p.writes()).toEqual([{ method: "PUT", path: "jobs/job-1", filter: null, body: { name: "18 Harbor Ln - Repair" } }]);
    expect(done).toMatchObject({ status: "updated", verified: true });
  });

  it("with other job fields, one PUT carries them all", async () => {
    const p = provider();
    await draftAndConfirm(client(p), { jnid: "job-1", name: "18 Harbor Lane - Repair", description: "New" });
    expect(p.writes()[0]!.body).toEqual({ name: "18 Harbor Lane - Repair", description: "New" });
  });

  it("warns when the new name does not contain the street address, or the job has none", async () => {
    const a = await client(provider()).updateJob({ jnid: "job-1", name: "Hale roof" }) as Row;
    expect(String(a.warnings)).toContain("does not contain the job's street address, \"18 Harbor Lane\"");
    const b = await client(provider({ job: { ...baseJob, address_line1: null } })).updateJob({ jnid: "job-1", name: "Hale roof" }) as Row;
    expect(b.warnings).toContain("The job has no street address, so the new name was not compared with it.");
  });

  it("warns when another active job has the new name; a failed check is reported", async () => {
    const taken = provider({ sameNameJobs: [{ jnid: "job-1", name: "18 Harbor Lane - Repair", is_active: true }, { jnid: "job-2", number: "1002", name: "18 harbor lane - repair", is_active: true }] });
    const a = await client(taken).updateJob({ jnid: "job-1", name: "18 Harbor Lane - Repair" }) as Row;
    expect(a.warnings).toContain("Another active job already has the name \"18 Harbor Lane - Repair\" (number 1002).");
    const failed = provider({ sameNameJobsStatus: 500 });
    const b = await client(failed).updateJob({ jnid: "job-1", name: "18 Harbor Lane - Repair" }) as Row;
    expect(b.warnings).toContain("It could not be checked whether another active job already has this name; search for it before confirming.");
    expect(failed.writes()).toHaveLength(0);
  });

  it("the same name is unchanged and sends nothing", async () => {
    const p = provider();
    const result = await client(p).updateJob({ jnid: "job-1", name: "18 Harbor Lane", confirm: true, draft_id: "d00000000" }) as Row;
    expect(result).toMatchObject({ status: "unchanged", changes: [] });
    expect(p.writes()).toHaveLength(0);
    expect(p.calls.some((c) => c.path === "jobs" )).toBe(false);
  });

  it("a name changed in JobNimbus since the draft blocks the confirm", async () => {
    const p = provider();
    const c = client(p);
    const draft = await c.updateJob({ jnid: "job-1", name: "18 Harbor Lane - Repair" }) as Row;
    p.setJob({ ...baseJob, name: "18 Harbor Lane - Reroof" });
    const result = await c.updateJob({ jnid: "job-1", name: "18 Harbor Lane - Repair", confirm: true, draft_id: draft.draft_id as string }) as Row;
    expect(result.status).toBe("blocked_changed_since_draft");
    expect(p.writes()).toHaveLength(0);
  });

  it("a read-back without the new name gives verified false", async () => {
    const p = provider({ afterPut: (saved) => ({ ...saved, name: "18 Harbor Lane" }) });
    const result = await draftAndConfirm(client(p), { jnid: "job-1", name: "18 Harbor Lane - Repair" });
    expect(result).toMatchObject({ status: "updated", verified: false });
    expect(String(result.warnings)).toContain("does not show the new name");
    expect(p.writes()).toHaveLength(1);
  });

  it("a job update without a name leaves the name out of its draft_id", async () => {
    // Same job and fields as the pinned draft of tests/job-update.test.ts; the job now also carries address_line1 and primary.
    const p = provider({ job: { jnid: "job-1", number: "1001", name: "12 Test Lane", record_type_name: "Retail", status_name: "Lead", is_active: true, sales_rep: "rep-old", sales_rep_name: "Olga Old", source: 1, source_name: "Website", description: "Old text", owners: [{ id: "rep-old" }, { id: "pm-1" }], address_line1: "12 Test Lane" } });
    const draft = await client(p).updateJob({ jnid: "job-1", description: "New text" }) as Row;
    const pinned = provider({ job: { jnid: "job-1", number: "1001", name: "12 Test Lane", record_type_name: "Retail", status_name: "Lead", is_active: true, sales_rep: "rep-old", sales_rep_name: "Olga Old", source: 1, source_name: "Website", description: "Old text", owners: [{ id: "rep-old" }, { id: "pm-1" }] } });
    const baseline = await client(pinned).updateJob({ jnid: "job-1", description: "New text" }) as Row;
    expect(String(draft.draft_id).slice(0, 9)).toBe(String(baseline.draft_id).slice(0, 9));
    expect(draft.draft_id).not.toBe(baseline.draft_id);
  });
});

describe("audit", () => {
  it("records a contact rename as update_contact, a job name as update_job, and nothing for a draft", async () => {
    const audit = new MemoryAudit();
    const p = provider();
    const c = new AuditingJobNimbusClient(config, p.fetchMock, audit, "ops@summit-roofing.example");
    await c.updateJob({ jnid: "c-1", last_name: "Hale" });
    await c.updateJob({ jnid: "job-1", name: "18 Harbor Lane - Repair" });
    expect(audit.rows).toHaveLength(0);
    await draftAndConfirm(c, { jnid: "c-1", last_name: "Hale" });
    await draftAndConfirm(c, { jnid: "job-1", name: "18 Harbor Lane - Repair" });
    expect(audit.rows).toEqual([
      expect.objectContaining({ action: "update_contact", target_id: "c-1", outcome: "ok" }),
      expect.objectContaining({ action: "update_job", target_id: "job-1", outcome: "ok" }),
    ]);
  });

  it("records an unconfirmed contact rename, and a rejected one as failed", async () => {
    for (const [status, outcome] of [[502, "unconfirmed"], [400, "failed"]] as const) {
      const audit = new MemoryAudit();
      const p = provider({ putStatus: status });
      const c = new AuditingJobNimbusClient(config, p.fetchMock, audit, "ops@summit-roofing.example");
      await expect(draftAndConfirm(c, { jnid: "c-1", last_name: "Hale" })).rejects.toThrow();
      expect(audit.rows).toEqual([expect.objectContaining({ action: "update_contact", outcome })]);
    }
  });
});

describe("over MCP", () => {
  const closeables: Array<{ close(): Promise<void> }> = [];
  afterEach(async () => { await Promise.all(closeables.splice(0).map((item) => item.close())); });
  async function connect(profileConfig: AppConfig, fetchMock: typeof fetch) {
    const server = createServer(profileConfig, fetchMock);
    const mcp = new Client({ name: "contact-rename-test", version: "1.0.0" });
    closeables.push(mcp, server);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), mcp.connect(a)]);
    return mcp;
  }

  it("publishes the rename fields without patterns or lengths, with their title and parameter descriptions", async () => {
    const ops = await connect({ ...config, permissionProfile: "ops", allowedTools: [...READONLY_TOOLS, ...OPS_WRITE_TOOLS, ...FINANCE_READ_TOOLS] }, provider().fetchMock);
    const tool = (await ops.listTools()).tools.find((t) => t.name === "jobnimbus_update_job")!;
    expect(tool.title).toBe("Update JobNimbus job, or rename a contact");
    expect(tool.description).toContain("or renames a JobNimbus contact (customer): its jnid with first_name, last_name or company, nothing else.");
    const properties = tool.inputSchema.properties as Record<string, Row>;
    expect(properties.jnid!.description).toBe("jnid of the exact job, or of the contact to rename (client.id), from jobnimbus_search_jobs");
    expect(properties.name).toEqual({ type: "string", description: "New job name" });
    expect(properties.first_name).toEqual({ type: "string", description: "Contact rename only, like last_name and company" });
    expect(properties.last_name).toEqual({ type: "string" });
    expect(properties.company).toEqual({ type: "string" });
    // No "no control characters" pattern is published; formats the model needs are.
    const published = JSON.stringify(tool.inputSchema);
    expect(published).not.toContain("u0000");
    expect(properties.jnid!.pattern).toBeDefined();
    expect(properties.draft_id!.pattern).toBeDefined();
    expect(JSON.stringify(properties.custom_fields)).toContain("\\\\d{4}");
    expect(ops.getInstructions()).toContain("a job's name, sales rep, lead source, description and six custom fields, contact names, and new contacts, jobs and work orders");
  });

  it("renames a contact through the tool, and readonly does not offer it", async () => {
    const p = provider();
    const ops = await connect({ ...config, permissionProfile: "ops", allowedTools: [...READONLY_TOOLS, ...OPS_WRITE_TOOLS] }, p.fetchMock);
    const parse = (r: Awaited<ReturnType<typeof ops.callTool>>) => JSON.parse((r.content as Array<{ text: string }>)[0]!.text) as Row;
    const draft = parse(await ops.callTool({ name: "jobnimbus_update_job", arguments: { jnid: "c-1", last_name: "Hale" } }));
    expect(draft.status).toBe("draft_not_sent");
    const done = parse(await ops.callTool({ name: "jobnimbus_update_job", arguments: { jnid: "c-1", last_name: "Hale", confirm: true, draft_id: draft.draft_id } }));
    expect(done).toMatchObject({ status: "updated", verified: true });
    const both = await ops.callTool({ name: "jobnimbus_update_job", arguments: { jnid: "c-1", last_name: "Hale", name: "X" } });
    expect(both.isError).toBe(true);
    expect(p.writes()).toHaveLength(1);
    const readonly = await connect({ ...config, permissionProfile: "readonly", allowedTools: [...READONLY_TOOLS] }, provider().fetchMock);
    expect((await readonly.listTools()).tools.some((t) => t.name === "jobnimbus_update_job")).toBe(false);
    const refused = await readonly.callTool({ name: "jobnimbus_update_job", arguments: { jnid: "c-1", last_name: "Hale" } }).catch((e: unknown) => e);
    expect(JSON.stringify(refused)).toMatch(/not found|Unknown tool|-32602/i);
  });
});
