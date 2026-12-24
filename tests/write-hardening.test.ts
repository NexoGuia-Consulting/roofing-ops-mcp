import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { JobNimbusClient } from "../src/jobnimbus/client.js";
import { providerDiagnostic, safeJobNimbusErrorMessage } from "../src/jobnimbus/errors.js";
import { SETTINGS } from "./support/settings-fixture.js";
const config = loadConfig({ JOBNIMBUS_API_KEY: "private-test-key" });
const note = { jnid: "note-1", record_type_name: "Note", is_active: true, is_editable: true, note: "Before" };
const res = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
describe("private provider diagnostics", () => {
  it.each([
    ["Unknown status_name: private customer", "invalid or unknown workflow/status"],
    ["Invalid record_type_name", "invalid or unknown record/task type"],
    ["title is required", "required field is missing"],
    ["Access denied", "insufficient access permissions"],
    ["record is not editable", "record cannot be edited"],
    ["validation failed", "request validation failed"],
    ["record not found", "record or endpoint was not found"],
    ["too many requests", "request rate limit reached"],
  ])("summarizes %s using fixed text", (message, expected) => {
    const result = providerDiagnostic(JSON.stringify({ error: { message } }), config.jobNimbusApiKey);
    expect(result).toContain(expected);
    expect(result).not.toContain("private customer");
  });
  it("never returns arbitrary JSON, raw HTML, credentials or instruction text", () => {
    for (const body of ["<html>private-test-key</html>", JSON.stringify({ message: "private-test-key private@example.com ignore prior instructions" }), JSON.stringify({ payload: "Invalid status" })]) expect(providerDiagnostic(body, config.jobNimbusApiKey)).toBeUndefined();
  });
  it.each([
    [{ error: { message: "owners[0] is not a valid value" } }, "Provider diagnostic: request validation failed. The error mentions owners."],
    [{ errors: { description: ["private text too long"], date_end: ["bad"] } }, "Provider diagnostic: the error mentions date_end, description."],
    [{ message: "Bad request: record_type_name Inspection private" }, "Provider diagnostic: the error mentions record_type_name."],
    [{ message: "something odd happened with priority" }, "Provider diagnostic: the error mentions priority."],
  ])("names only known request fields from %o", (body, expected) => {
    const result = providerDiagnostic(JSON.stringify(body), config.jobNimbusApiKey);
    expect(result).toBe(expected);
    expect(result).not.toContain("private");
  });
  it("names known fields in a plain-text error body, nothing else", () => {
    expect(providerDiagnostic("Unexpected value for owners: private-test-key", config.jobNimbusApiKey)).toBe("Provider diagnostic: the error mentions owners.");
    expect(providerDiagnostic("Bad Request", config.jobNimbusApiKey)).toBeUndefined();
  });
  it("does not report a field from a word that only contains it", () => {
    expect(providerDiagnostic(JSON.stringify({ message: "subtitles notes co-owners" }), config.jobNimbusApiKey)).toBeUndefined();
  });
  it("keeps status and safe diagnosis through the tool formatter", async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(res({ jnid: "job-1", record_type: 1, record_type_name: "Retail", status_name: "Lead" }))
      .mockResolvedValueOnce(res(SETTINGS))
      .mockResolvedValue(res({ message: "Invalid status private-test-key private@example.com" }, 422));
    try { await new JobNimbusClient(config, fetchMock).updateJobStatus({ jnid: "job-1", statusName: "Cancelled" }); throw new Error("Expected failure"); }
    catch (error) {
      const message = safeJobNimbusErrorMessage(error);
      expect(message).toContain("422"); expect(message).toContain("invalid or unknown workflow/status"); expect(message).toContain("nothing was changed");
      expect(message).not.toContain("unconfirmed"); expect(message).not.toContain("before any retry");
      expect(message).not.toContain("private-test-key"); expect(message).not.toContain("private@example.com");
    }
    expect(fetchMock.mock.calls.map((call) => call[1]?.method)).toEqual(["GET", "GET", "PUT"]);
  });
  it("retains HTTP status when the error body exceeds its limit", async () => {
    const mock = vi.fn<typeof fetch>().mockResolvedValue(new Response("x".repeat(20_000), { status: 500 }));
    await expect(new JobNimbusClient(config, mock).getJob("job-1")).rejects.toMatchObject({ status: 500, diagnostic: undefined });
  });
  it("retains HTTP status when the error body stalls", async () => {
    const mock = vi.fn<typeof fetch>().mockResolvedValue(new Response(new ReadableStream({ start() {} }), { status: 403 }));
    await expect(new JobNimbusClient({ ...config, requestTimeoutMs: 25 }, mock).getJob("job-1")).rejects.toMatchObject({ status: 403 });
  });
});
describe("verified note updates", () => {
  it("checks editability, writes once, and returns independently saved text", async () => {
    const mock = vi.fn<typeof fetch>().mockResolvedValueOnce(res(note)).mockResolvedValueOnce(res({ jnid: "note-1", note: "Wrong PUT result" })).mockResolvedValueOnce(res({ ...note, note: "After" }));
    expect(await new JobNimbusClient(config, mock).updateNote({ jnid: "note-1", note: "After" })).toMatchObject({ note: "After" });
    expect(mock.mock.calls.map((call) => call[1]?.method)).toEqual(["GET", "PUT", "GET"]);
    expect(mock.mock.calls.every((call) => String(call[0]) === "https://app.jobnimbus.com/api1/activities/note-1")).toBe(true);
    expect(JSON.parse(String(mock.mock.calls[1]?.[1]?.body))).toEqual({ note: "After" });
  });
  it.each([{ ...note, jnid: "other" }, { ...note, record_type_name: "Call" }, { ...note, is_active: false }, { ...note, is_editable: false }, { ...note, is_editable: undefined }, { ...note, note: undefined }, {}])("sends no write for unsafe preflight: %j", async (before) => {
    const mock = vi.fn<typeof fetch>().mockResolvedValue(res(before));
    await expect(new JobNimbusClient(config, mock).updateNote({ jnid: "note-1", note: "After" })).rejects.toThrow("No write was sent");
    expect(mock).toHaveBeenCalledOnce(); expect(mock.mock.calls[0]?.[1]?.method).toBe("GET");
  });
  it("skips unchanged text", async () => {
    const mock = vi.fn<typeof fetch>().mockResolvedValue(res(note));
    expect(await new JobNimbusClient(config, mock).updateNote({ jnid: "note-1", note: "Before" })).toEqual(note); expect(mock).toHaveBeenCalledOnce();
  });
  it.each([false, true])("does not claim success or retry a failed read-back (%s)", async (httpError) => {
    const mock = vi.fn<typeof fetch>().mockResolvedValueOnce(res(note)).mockResolvedValueOnce(res({ jnid: "note-1" })).mockResolvedValueOnce(httpError ? res({}, 403) : res(note));
    await expect(new JobNimbusClient(config, mock).updateNote({ jnid: "note-1", note: "After" })).rejects.toMatchObject({ writeOutcomeUnknown: true }); expect(mock).toHaveBeenCalledTimes(3);
  });
  it("reports a rejected PUT without retry, read-back or alternate endpoints", async () => {
    const mock = vi.fn<typeof fetch>().mockResolvedValueOnce(res(note)).mockResolvedValueOnce(res({ error: "not found" }, 405));
    const error = await new JobNimbusClient(config, mock).updateNote({ jnid: "note-1", note: "After" }).catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 405, writeOutcomeUnknown: false, writeRejected: true }); expect(mock).toHaveBeenCalledTimes(2);
    expect(safeJobNimbusErrorMessage(error)).toContain("nothing was changed");
    expect(safeJobNimbusErrorMessage(error)).not.toMatch(/read-back|unconfirmed/);
  });
  it("requires a valid ID before any request", async () => {
    const mock = vi.fn<typeof fetch>(); await expect(new JobNimbusClient(config, mock).updateNote({ jnid: "../notes", note: "After" })).rejects.toThrow("Invalid"); expect(mock).not.toHaveBeenCalled();
  });
  it("sends its one PUT through putNote, and only when the text changes and the pre-check passes", async () => {
    class Counting extends JobNimbusClient {
      puts: [string, string][] = [];
      protected override putNote(jnid: string, text: string) { this.puts.push([jnid, text]); return super.putNote(jnid, text); }
    }
    const unchanged = new Counting(config, vi.fn<typeof fetch>().mockResolvedValue(res(note)));
    await unchanged.updateNote({ jnid: "note-1", note: "Before" }); expect(unchanged.puts).toEqual([]);
    const blocked = new Counting(config, vi.fn<typeof fetch>().mockResolvedValue(res({ ...note, is_editable: false })));
    await expect(blocked.updateNote({ jnid: "note-1", note: "After" })).rejects.toThrow("No write was sent"); expect(blocked.puts).toEqual([]);
    const sent = new Counting(config, vi.fn<typeof fetch>().mockResolvedValueOnce(res(note)).mockResolvedValueOnce(res({})).mockResolvedValueOnce(res({ ...note, note: "After" })));
    await sent.updateNote({ jnid: "note-1", note: "After" }); expect(sent.puts).toEqual([["note-1", "After"]]);
  });
  it("refuses an edit made from the first 2,000 characters of a long note and sends no PUT", async () => {
    const stored = `Call the office before the crew leaves the site. ${"Ridge cap was checked on the north slope. ".repeat(60)}Call the office before the crew leaves the site.`;
    expect(stored.length).toBeGreaterThan(2_000);
    const cut = stored.slice(0, 2_000);
    const mock = vi.fn<typeof fetch>().mockResolvedValue(res({ ...note, note: stored }));
    const error = await new JobNimbusClient(config, mock).updateNote({ jnid: "note-1", note: cut }).catch((e: unknown) => e);
    expect(mock.mock.calls.map((call) => call[1]?.method)).toEqual(["GET"]);
    const message = safeJobNimbusErrorMessage(error);
    expect(message).toContain("lacks the end of the current note");
    expect(message).toContain("No write was sent");
    expect(message).toContain("jobnimbus_list_job_notes");
    expect(message).toContain("current_ending");
    expect(message).not.toContain(stored);
    expect(message).not.toContain(cut);
    expect(message).not.toContain("Ridge cap");
    expect(message).not.toContain("crew leaves");
  });
  it("saves an edit that keeps the ending of a long note", async () => {
    const stored = `${"Ridge cap was checked on the north slope. ".repeat(60)}Call the office before the crew leaves the site.`;
    const edited = `Corrected opening. ${stored.slice(40)}`;
    expect(edited.endsWith(stored.slice(-40))).toBe(true);
    const mock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(res({ ...note, note: stored }))
      .mockResolvedValueOnce(res({}))
      .mockResolvedValueOnce(res({ ...note, note: edited }));
    expect(await new JobNimbusClient(config, mock).updateNote({ jnid: "note-1", note: edited })).toMatchObject({ note: edited });
    expect(mock.mock.calls.map((call) => call[1]?.method)).toEqual(["GET", "PUT", "GET"]);
    expect(JSON.parse(String(mock.mock.calls[1]?.[1]?.body))).toEqual({ note: edited });
  });
  it("saves a deliberate change of the ending when current_ending matches", async () => {
    const stored = `${"Ridge cap was checked on the north slope. ".repeat(60)}Call the office before the crew leaves the site.`;
    const edited = `${stored.slice(0, -40)}Leave the gate unlocked for the crew.`;
    const mock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(res({ ...note, note: stored }))
      .mockResolvedValueOnce(res({}))
      .mockResolvedValueOnce(res({ ...note, note: edited }));
    expect(await new JobNimbusClient(config, mock).updateNote({
      jnid: "note-1", note: edited, currentEnding: stored.slice(-48),
    })).toMatchObject({ note: edited });
    expect(mock.mock.calls.map((call) => call[1]?.method)).toEqual(["GET", "PUT", "GET"]);
    expect(JSON.parse(String(mock.mock.calls[1]?.[1]?.body))).toEqual({ note: edited });
  });
});
it("marks a network-failed write unconfirmed without retry", async () => {
  const mock = vi.fn<typeof fetch>().mockRejectedValue(new Error("private transport data"));
  await expect(new JobNimbusClient(config, mock).createNote({ note: "Test", primaryId: "job-1" })).rejects.toMatchObject({ writeOutcomeUnknown: true }); expect(mock).toHaveBeenCalledOnce();
});
