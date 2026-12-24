import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { JobNimbusClient } from "../src/jobnimbus/client.js";
import { findContacts } from "../src/jobnimbus/find-contacts.js";
import { wordMatcher, nameTerms } from "../src/jobnimbus/text-match.js";

const config = loadConfig({ JOBNIMBUS_API_KEY: "notes-test-secret" });
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
function clientWith(handler: (url: URL) => unknown) {
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input) => json(handler(new URL(String(input)))));
  return { client: new JobNimbusClient(config, fetchMock), fetchMock };
}
const note = (i: number, extra: Record<string, unknown> = {}) => ({
  jnid: `n${i}`, note: `Note ${i}`, primary: { id: "job-1" }, related: [{ id: "job-1" }], record_type_name: "Note",
  is_active: true, date_created: 1_700_000_000 + i, created_by: "u1", created_by_name: "Riley", ...extra,
});

describe("jobnimbus_list_job_notes", () => {
  it("pages through every note of a job with full text", async () => {
    const long = "x".repeat(15_000);
    const { client, fetchMock } = clientWith((url) => url.pathname === "/api1/jobs/job-1"
      ? { jnid: "job-1", number: "9102", name: "27 Granite Point Rd" }
      : { count: 14, results: undefined, activity: [note(11, { note: long }), note(12), note(13), note(14)] });
    const result = await client.listJobNotes({ jnid: "job-1", limit: 4, from: 10 });
    const url = new URL(String(fetchMock.mock.calls[1]![0]));
    expect(url.pathname).toBe("/api1/activities");
    expect(url.searchParams.get("from")).toBe("10");
    expect(url.searchParams.get("size")).toBe("4");
    expect(url.searchParams.get("sort_direction")).toBe("desc");
    expect(JSON.parse(url.searchParams.get("filter")!).must).toContainEqual({ term: { record_type_name: "Note" } });
    expect(result).toMatchObject({ job: { number: "9102" }, returned: 4, total_notes: 14, has_more: false, next_from: null, incomplete: false });
    expect(result.notes[0]).toMatchObject({ note: long, text_truncated: false, author: { name: "Riley" } });
  });

  it("reports next_from while more notes exist and drops unrelated rows", async () => {
    const { client } = clientWith((url) => url.pathname === "/api1/jobs/job-1"
      ? { jnid: "job-1" }
      : { count: 14, activity: [note(1), note(2, { primary: { id: "other" }, related: [] })] });
    const result = await client.listJobNotes({ jnid: "job-1", limit: 2, order: "oldest" });
    expect(result).toMatchObject({ returned: 1, has_more: true, next_from: 2, incomplete: true });
    expect(result.incomplete_reasons.join(" ")).toContain("from=2");
  });

  it("does not read notes when the job is invalid", async () => {
    const { client, fetchMock } = clientWith(() => ({ jnid: "other" }));
    await expect(client.listJobNotes({ jnid: "job-1" })).rejects.toThrow(/invalid job/);
    expect(fetchMock).toHaveBeenCalledOnce();
    await expect(client.listJobNotes({ jnid: "../x" } as never)).rejects.toThrow(/Invalid job notes input/);
  });

  it("job context points to the notes tool when more notes exist", async () => {
    const { client } = clientWith((url) => {
      if (url.pathname === "/api1/jobs/job-1") return { jnid: "job-1", primary: { id: "c1" } };
      if (url.pathname === "/api1/contacts/c1") return { jnid: "c1", display_name: "Meg" };
      if (url.pathname === "/api1/activities") return { count: 14, activity: [note(1)] };
      return { count: 0, results: [] };
    });
    const result = await client.getJobContext({ jnid: "job-1", notes_limit: 1 });
    expect(result.incomplete_reasons.join(" ")).toContain("jobnimbus_list_job_notes");
  });
});

describe("private notes on jobnimbus_list_job_notes", () => {
  const hidden = (i: number, extra: Record<string, unknown> = {}) => note(i, {
    note: `Hidden body ${i}`, created_by: `priv-author-${i}`, created_by_name: `Hidden Author ${i}`, ...extra,
  });

  it("leaves out a private note and a malformed mark, and shows false, null and missing", async () => {
    const rows = [
      hidden(1, { is_private: true }),
      hidden(2, { is_private: "false" }),
      note(3, { note: "Shown false body", is_private: false }),
      note(4, { note: "Shown null body", is_private: null }),
      note(5, { note: "Shown absent body" }),
    ];
    const { client } = clientWith((url) => url.pathname === "/api1/jobs/job-1"
      ? { jnid: "job-1" } : { count: rows.length, activity: rows });
    const result = await client.listJobNotes({ jnid: "job-1", limit: 20 });
    expect(result.notes.map((item) => item.note)).toEqual(["Shown false body", "Shown null body", "Shown absent body"]);
    expect(result).toMatchObject({ returned: 3, total_notes: 5, private_left_out: 2 });
    expect(result.incomplete_reasons).toEqual(["2 private note(s) were left out."]);
    expect(JSON.stringify(result)).not.toMatch(/Hidden body|Hidden Author|priv-author-|"n1"|"n2"/);
  });

  it("pages by the rows JobNimbus returned, so a page of only private notes still has next_from", async () => {
    const { client } = clientWith((url) => {
      if (url.pathname === "/api1/jobs/job-1") return { jnid: "job-1" };
      return Number(url.searchParams.get("from")) === 0
        ? { count: 3, activity: [hidden(1, { is_private: true }), hidden(2, { is_private: true })] }
        : { count: 3, activity: [note(3, { note: "Later public note" })] };
    });
    const page = await client.listJobNotes({ jnid: "job-1", limit: 2 });
    expect(page).toMatchObject({ returned: 0, private_left_out: 2, has_more: true, next_from: 2, notes: [] });
    const next = await client.listJobNotes({ jnid: "job-1", limit: 2, from: page.next_from! });
    expect(next.notes.map((item) => item.note)).toEqual(["Later public note"]);
  });
});

describe("estimate full text", () => {
  const scope = "Remove and replace roof. ".repeat(100);
  const estimate = { jnid: "est1", type: "estimate", total: 100, items: [{ name: "Scope", description: scope }], internal_note: "private" };
  it("previews by default and hints at full_text", async () => {
    const result = await clientWith(() => estimate).client.getFinance("estimates", { jnid: "est1" });
    expect((result.record.items as { description: string }[])[0]!.description).toHaveLength(300);
    expect(result).toMatchObject({ full_text: false, display_text_truncated: true });
    expect((result as { truncated_hint?: string }).truncated_hint).toContain("full_text=true");
  });
  it("returns the complete scope with full_text=true, without internal notes", async () => {
    const result = await clientWith(() => estimate).client.getFinance("estimates", { jnid: "est1", full_text: true });
    expect((result.record.items as { description: string }[])[0]!.description).toBe(scope);
    expect(result).toMatchObject({ full_text: true, display_text_truncated: false });
    expect(JSON.stringify(result)).not.toContain("private");
  });
  it("keeps a total budget for very long estimates", async () => {
    const items = Array.from({ length: 30 }, () => ({ name: "Item", description: "y".repeat(20_000) }));
    const result = await clientWith(() => ({ jnid: "est1", items })).client.getFinance("estimates", { jnid: "est1", full_text: true });
    const total = (result.record.items as { description: string }[]).reduce((sum, item) => sum + item.description.length, 0);
    expect(total).toBeLessThanOrEqual(200_000 + 30 * 300);
    expect(result.display_text_truncated).toBe(true);
  });
});

describe("partial name matching", () => {
  it("matches word starts and street abbreviations", () => {
    const match = wordMatcher("27 Granite Point")!;
    expect(match(["27 Granite Point Rd"])).toBe(true);
    expect(match(["27 Granite Pt Road"])).toBe(true);
    expect(match(["275 Granite Point Rd"])).toBe(false);
    expect(wordMatcher("gran poi")!(["27 Granite Point Rd"])).toBe(true);
    expect(wordMatcher("O'Neil")!(["Pat ONeil"])).toBe(true);
    expect(wordMatcher("!!")).toBeNull();
    expect(nameTerms("Meg Quillfeather")).toEqual([]);
  });

  it("find_contacts tries first and last name for one word", async () => {
    const read = vi.fn(async (path: string) => {
      const filter = JSON.parse(new URL(`https://x/${path}`).searchParams.get("filter")!);
      expect(filter.should).toContainEqual({ terms: { last_name: ["Quillfeather", "quillfeather", "QUILLFEATHER"] } });
      expect(filter.minimum_should_match).toBe(1);
      return { count: 1, results: [{ jnid: "c1", is_active: true, display_name: "Meg Quillfeather", first_name: "Meg", last_name: "Quillfeather", date_created: 1_790_000_000 }] };
    });
    const result = await findContacts({ query: "Quillfeather" }, 100, read);
    expect(result.total_contacts).toBe(1);
    expect(result.warnings).toEqual([]);
  });
});
