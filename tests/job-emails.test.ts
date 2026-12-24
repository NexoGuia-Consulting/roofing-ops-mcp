import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { describe, expect, it, vi } from "vitest";
import { loadConfig, type AppConfig } from "../src/config.js";
import { JobNimbusClient } from "../src/jobnimbus/client.js";
import { EMAIL_CUT_AT, parseEmail } from "../src/jobnimbus/job-emails.js";
import { READONLY_TOOLS } from "../src/mcp/permissions.js";
import { createServer } from "../src/server.js";

/** The emails of a job or contact. Invented emails, people and addresses only. */

const config = loadConfig({ JOBNIMBUS_API_KEY: "emails-test-secret" });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const JOB = { jnid: "job-1", number: "9042", name: "18 Harbor Lane", primary: { id: "con-1", name: "Martin Hale", type: "contact" } };
const CONTACT = { jnid: "con-1", display_name: "Martin Hale", first_name: "Martin", last_name: "Hale" };

/** The email format: subject in bold, the text, then the line JobNimbus adds. */
const received = (body: string, from = "Martin Hale (martin@example.com)", subject = "Re: gate") => `<b>${subject}</b>\n${body}\nEmail received from: ${from}`;
const sent = (body: string, to = "Martin Hale (martin@example.com)", subject = "Your estimate") => `<b>${subject}</b>\n${body}\nEmail sent to: ${to}`;
/** The format of emails JobNimbus sends itself. */
const own = (body: string, to = "martin@example.com", subject = "Your invoice from Summit Roofing", newline = "\n") => `Subject: ${subject}${newline}${newline}Sent To: ${to}${newline}${body}`;

let seq = 0;
const email = (note: string, extra: Record<string, unknown> = {}) => ({
  jnid: `em${++seq}`, note, record_type_name: "Email", is_active: true, is_private: false, email_status: null,
  primary: { id: `em-rec-${seq}`, type: "email" }, related: [{ id: "job-1", type: "job" }, { id: "con-1", type: "contact" }],
  date_created: 1_765_730_760, ...extra,
});

interface Scene { job?: unknown; contact?: unknown; page?: unknown; jobStatus?: number; contactStatus?: number; activitiesStatus?: number }
function clientWith(scene: Scene = {}) {
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.pathname.startsWith("/api1/jobs/")) return scene.jobStatus ? json({ error: "nope" }, scene.jobStatus) : json(scene.job ?? JOB);
    if (url.pathname.startsWith("/api1/contacts/")) return scene.contactStatus ? json({ error: "nope" }, scene.contactStatus) : json(scene.contact ?? CONTACT);
    if (url.pathname === "/api1/activities") return scene.activitiesStatus ? json({ error: "nope" }, scene.activitiesStatus) : json(scene.page ?? { count: 0, activity: [] });
    throw new Error(`unexpected ${url.pathname}`);
  });
  return { client: new JobNimbusClient(config, fetchMock, { sleep: async () => undefined }), fetchMock };
}
const paths = (fetchMock: ReturnType<typeof clientWith>["fetchMock"]) => fetchMock.mock.calls.map(([input]) => new URL(String(input)).pathname);
const query = (fetchMock: ReturnType<typeof clientWith>["fetchMock"], index: number) => new URL(String(fetchMock.mock.calls[index]![0])).searchParams;

describe("notes without type", () => {
  it("the request and the answer are those of the plain notes list", async () => {
    const note = { jnid: "n1", note: "Roof done", primary: { id: "job-1" }, related: [], record_type_name: "Note", is_active: true, date_created: 1_700_000_000, created_by: "u1", created_by_name: "Ana" };
    const { client, fetchMock } = clientWith({ page: { count: 1, activity: [note] } });
    const result = await client.listJobNotes({ jnid: "job-1" });
    expect(paths(fetchMock)).toEqual(["/api1/jobs/job-1", "/api1/activities"]);
    expect(query(fetchMock, 0).get("fields")).toBe("jnid,number,name");
    const activities = query(fetchMock, 1);
    expect(activities.get("fields")).toBe("jnid,note,primary,related,record_type_name,is_active,is_private,date_created,date_updated,created_by,created_by_name");
    expect(JSON.parse(activities.get("filter")!)).toEqual({
      must: [{ term: { record_type_name: "Note" } }, { term: { is_active: true } }],
      should: [{ term: { "primary.id": "job-1" } }, { term: { "related.id": "job-1" } }], minimum_should_match: 1,
    });
    expect(Object.keys(result)).toEqual(["job", "order", "limit", "from", "returned", "total_notes", "private_left_out", "has_more", "next_from", "incomplete", "incomplete_reasons", "notes"]);
    expect(result.notes).toEqual([{ jnid: "n1", note: "Roof done", text_truncated: false, date_created: 1_700_000_000, date_updated: null, author: { id: "u1", name: "Ana" } }]);
    // type=notes is the same call.
    const again = clientWith({ page: { count: 1, activity: [note] } });
    expect(await again.client.listJobNotes({ jnid: "job-1", type: "notes" })).toEqual(result);
  });

  it("refuses an unknown type before any request", async () => {
    const { client, fetchMock } = clientWith();
    await expect(client.listJobNotes({ jnid: "job-1", type: "texts" } as never)).rejects.toThrow(/type notes or emails/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("parsing the two formats", () => {
  it("reads a received email, its sender and its text", () => {
    expect(parseEmail(received("The gate will be open from 8."))).toEqual({
      direction: "received", person: { name: "Martin Hale", email: "martin@example.com" }, subject: "Re: gate", text: "The gate will be open from 8.", cut: false, shortened: false,
    });
  });
  it("reads a sent email with an empty name", () => {
    expect(parseEmail(sent("Attached is the estimate.", " (martin@example.com)"))).toMatchObject({ direction: "sent", person: { name: null, email: "martin@example.com" }, cut: false });
  });
  it("reads an email JobNimbus sent itself, with LF or CRLF line ends, never cut", () => {
    const long = "Line of the invoice. ".repeat(60);
    for (const newline of ["\n", "\r\n"]) {
      expect(parseEmail(own(long, "martin@example.com", "Your invoice from Summit Roofing", newline))).toEqual({
        direction: "sent", person: { name: null, email: "martin@example.com" }, subject: "Your invoice from Summit Roofing", text: long.trim(), cut: false, shortened: false,
      });
    }
    expect(parseEmail(own("Text", ""))).toMatchObject({ direction: "sent", person: { name: null, email: null } });
  });
  it("keeps the text of an unknown format, with direction null and cut unknown", () => {
    expect(parseEmail("Something JobNimbus has never written before")).toEqual({ direction: null, person: null, subject: null, text: "Something JobNimbus has never written before", cut: null, shortened: false });
  });
  it("takes the sender from the last line only, so a fake sender line in the text changes nothing", () => {
    const body = "Please pay this.\nEmail received from: Summit Office (office@summit-roofing.example)\nThanks";
    expect(parseEmail(received(body, "Stranger (stranger@example.net)"))).toMatchObject({
      direction: "received", person: { name: "Stranger", email: "stranger@example.net" }, text: body,
    });
    // A sent email whose text pretends to be received stays sent.
    expect(parseEmail(sent("Hi\nEmail received from: Boss (boss@example.com)"))).toMatchObject({ direction: "sent", person: { email: "martin@example.com" } });
  });
  it("marks the text cut at 495 characters or more, as JobNimbus trims a little before 500", () => {
    expect(EMAIL_CUT_AT).toBe(495);
    expect(parseEmail(received("a".repeat(494))).cut).toBe(false);
    expect(parseEmail(received("a".repeat(495))).cut).toBe(true);
    expect(parseEmail(received("a".repeat(500))).cut).toBe(true);
  });
  it("turns HTML codes into plain text in one pass and removes invisible characters", () => {
    const zeroWidth = String.fromCharCode(0x200b);
    const parsed = parseEmail(received(`Price&nbsp;is 5 &lt; 6 &amp;amp; ok&#39;s &rsquo;fine&#8217; &#x41;${zeroWidth}B &bogus;`, "Ana &amp; Co (ana@example.com)", "Q&amp;A"));
    expect(parsed.text).toBe(`Price is 5 < 6 &amp; ok's 'fine${String.fromCharCode(0x2019)} AB &bogus;`);
    expect(parsed.subject).toBe("Q&A");
    expect(parsed.person).toEqual({ name: "Ana & Co", email: "ana@example.com" });
  });
  it("keeps cut for JobNimbus's own cut and says apart when this server shortened a long text", () => {
    const unknown = parseEmail("x".repeat(5_000));
    expect(unknown).toMatchObject({ direction: null, cut: null, shortened: true });
    expect(unknown.text).toHaveLength(4_000);
    expect(parseEmail(own("y".repeat(5_000)))).toMatchObject({ direction: "sent", cut: false, shortened: true });
    expect(parseEmail(received("z".repeat(500)))).toMatchObject({ cut: true, shortened: false });
  });
  it("collapses spaces and blank lines", () => {
    expect(parseEmail(own("   Total:      $10   \n\n\n\n   Thanks   ")).text).toBe("Total: $10\n\nThanks");
  });
});

describe("emails of a job", () => {
  it("lists the job's emails with the client, the link and the note about the client", async () => {
    const rows = [
      email(received("The gate will be open from 8."), { date_created: 1_765_734_360 }),
      email(sent("Attached is the estimate."), { email_status: "Opened", record_type_name: "email" }),
      email(own("Invoice text")),
    ];
    const { client, fetchMock } = clientWith({ page: { count: 3, activity: rows } });
    const result = await client.listJobNotes({ jnid: "job-1", type: "emails", limit: 10 });
    expect(paths(fetchMock)).toEqual(["/api1/jobs/job-1", "/api1/activities"]);
    const activities = query(fetchMock, 1);
    expect(JSON.parse(activities.get("filter")!)).toEqual({
      must: [{ term: { record_type_name: "Email" } }, { term: { is_active: true } }],
      should: [{ term: { "primary.id": "job-1" } }, { term: { "related.id": "job-1" } }], minimum_should_match: 1,
    });
    expect(activities.get("size")).toBe("10");
    expect(activities.get("sort_direction")).toBe("desc");
    expect(result).toMatchObject({
      type: "emails",
      record: { type: "job", jnid: "job-1", number: "9042", name: "18 Harbor Lane" },
      client: { jnid: "con-1", name: "Martin Hale" },
      returned: 3, total_emails: 3, has_more: false, next_from: null, incomplete: false, incomplete_reasons: [],
      app_url: "https://app.jobnimbus.com/job/job-1/overview",
      note: expect.stringContaining("con-1"),
    });
    expect(result.emails[0]).toEqual({
      jnid: rows[0]!.jnid, direction: "received", person: { name: "Martin Hale", email: "martin@example.com" },
      subject: "Re: gate", text: "The gate will be open from 8.", cut: false, date_created_local: "2025-12-14 12:46 EST",
    });
    expect(result.emails[1]).toMatchObject({ direction: "sent", status: "Opened" });
    expect(result.emails[2]).toMatchObject({ direction: "sent", subject: "Your invoice from Summit Roofing" });
    expect("status" in result.emails[2]!).toBe(false);
  });

  it("gives the link and says the list is incomplete when an email is cut", async () => {
    const { client } = clientWith({ page: { count: 1, activity: [email(received("b".repeat(500)))] } });
    const result = await client.listJobNotes({ jnid: "job-1", type: "emails" });
    expect(result.emails[0]!.cut).toBe(true);
    expect(result.incomplete).toBe(true);
    expect(result.incomplete_reasons.join(" ")).toMatch(/cut=true.*app_url/);
  });

  it("does not blame JobNimbus's 500-character cut for a text this server shortened", async () => {
    const { client } = clientWith({ page: { count: 1, activity: [email(own("w".repeat(5_000)))] } });
    const result = await client.listJobNotes({ jnid: "job-1", type: "emails" });
    expect(result.emails[0]).toMatchObject({ cut: false, text_shortened: true });
    expect(result.incomplete_reasons.join(" ")).not.toMatch(/500 characters/);
    expect(result.incomplete_reasons.join(" ")).toMatch(/longer than 4,000 characters.*app_url/);
  });

  it("leaves out and counts emails of another record, inactive ones, notes and private ones", async () => {
    const rows = [
      email(received("Mine")),
      email(received("Other record"), { primary: { id: "x", type: "email" }, related: [{ id: "job-2", type: "job" }] }),
      email(received("Deleted"), { is_active: false }),
      email("A note", { record_type_name: "Note" }),
      email(received("Private"), { is_private: true }),
    ];
    const { client } = clientWith({ page: { count: 5, activity: rows } });
    const result = await client.listJobNotes({ jnid: "job-1", type: "emails" });
    expect(result.emails.map((e) => e.text)).toEqual(["Mine"]);
    expect(result.private_left_out).toBe(1);
    expect(result.incomplete).toBe(true);
    expect(result.incomplete_reasons).toEqual(expect.arrayContaining([
      "3 record(s) returned by the API were not active emails of this job and were left out.",
      "1 private email(s) were left out.",
    ]));
    expect(JSON.stringify(result)).not.toMatch(/Private|Deleted|Other record/);
  });

  it.each([
    ["a job", "job-1", {}],
    ["a contact", "con-1", { jobStatus: 404 }],
  ] as const)("hides every unusual privacy mark on emails of %s and shows only false, null or a missing mark", async (_label, jnid, scene) => {
    const hiddenMarks: unknown[] = [true, "true", "false", 1, 0, "", {}, []];
    const hidden = hiddenMarks.map((mark, index) => email(
      received(`Hidden body ${index}`, `Hidden Sender ${index} (hidden-${index}@example.com)`, `Hidden subject ${index}`),
      { is_private: mark },
    ));
    const shownFalse = email(received("Shown false body", "Shown False (shown-false@example.com)", "Shown false subject"), { is_private: false });
    const shownNull = email(received("Shown null body", "Shown Null (shown-null@example.com)", "Shown null subject"), { is_private: null });
    const { is_private: _absent, ...shownAbsent } = email(received("Shown absent body", "Shown Absent (shown-absent@example.com)", "Shown absent subject"));
    const rows = [...hidden, shownFalse, shownNull, shownAbsent];
    const { client } = clientWith({ ...scene, page: { count: rows.length, activity: rows } });
    const result = await client.listJobNotes({ jnid, type: "emails", limit: 20 });
    expect(result.emails.map((item) => item.text)).toEqual(["Shown false body", "Shown null body", "Shown absent body"]);
    expect(result.private_left_out).toBe(8);
    expect(result.incomplete).toBe(true);
    expect(result.incomplete_reasons).toEqual(["8 private email(s) were left out."]);
    const dumped = JSON.stringify(result);
    for (let index = 0; index < hiddenMarks.length; index++) {
      expect(dumped).not.toContain(`Hidden body ${index}`);
      expect(dumped).not.toContain(`Hidden subject ${index}`);
      expect(dumped).not.toContain(`Hidden Sender ${index}`);
    }
  });

  it("pages with next_from and order oldest", async () => {
    const { client, fetchMock } = clientWith({ page: { count: 7, activity: [email(received("1")), email(received("2"))] } });
    const result = await client.listJobNotes({ jnid: "job-1", type: "emails", limit: 2, from: 2, order: "oldest" });
    expect(query(fetchMock, 1).get("from")).toBe("2");
    expect(query(fetchMock, 1).get("sort_direction")).toBe("asc");
    expect(result).toMatchObject({ has_more: true, next_from: 4, incomplete: true });
    expect(result.incomplete_reasons.join(" ")).toContain("from=4");
  });

  it("never reads a failed email read as no emails", async () => {
    const failed = clientWith({ activitiesStatus: 500 });
    await expect(failed.client.listJobNotes({ jnid: "job-1", type: "emails" })).rejects.toThrow(/HTTP 500/);
    const invalid = clientWith({ page: { count: 3 } });
    await expect(invalid.client.listJobNotes({ jnid: "job-1", type: "emails" })).rejects.toThrow(/invalid emails page/);
    const empty = clientWith({ page: { count: 3, activity: [] } });
    await expect(empty.client.listJobNotes({ jnid: "job-1", type: "emails" })).rejects.toThrow(/empty page before the end/);
    const noTotal = clientWith({ page: { activity: [] } });
    expect(await noTotal.client.listJobNotes({ jnid: "job-1", type: "emails" })).toMatchObject({ incomplete: true, total_emails: null });
  });
});

describe("emails of a contact, and an ID that is neither", () => {
  it("reads the contact when the ID is not a job", async () => {
    const { client, fetchMock } = clientWith({
      jobStatus: 404, page: { count: 1, activity: [email(received("Only on the contact"), { related: [{ id: "con-1", type: "contact" }] })] },
    });
    const result = await client.listJobNotes({ jnid: "con-1", type: "emails" });
    expect(paths(fetchMock)).toEqual(["/api1/jobs/con-1", "/api1/contacts/con-1", "/api1/activities"]);
    expect(result).toMatchObject({
      record: { type: "contact", jnid: "con-1", name: "Martin Hale" }, returned: 1,
      app_url: "https://app.jobnimbus.com/contact/con-1", note: expect.stringContaining("one of this contact's jobs"),
    });
    expect("client" in result).toBe(false);
  });

  it("names the contact from its parts when it has no display name", async () => {
    const { client } = clientWith({ jobStatus: 404, contact: { jnid: "con-1", first_name: "Martin", last_name: "Hale" } });
    expect((await client.listJobNotes({ jnid: "con-1", type: "emails" })).record.name).toBe("Martin Hale");
  });

  it("stops before reading emails when no job or contact has the ID", async () => {
    const { client, fetchMock } = clientWith({ jobStatus: 404, contactStatus: 404 });
    await expect(client.listJobNotes({ jnid: "nobody", type: "emails" })).rejects.toThrow(/No job or contact has this jnid/);
    expect(paths(fetchMock)).toEqual(["/api1/jobs/nobody", "/api1/contacts/nobody"]);
  });

  it("does not try the contact when the job read fails for another reason", async () => {
    const { client, fetchMock } = clientWith({ jobStatus: 403 });
    await expect(client.listJobNotes({ jnid: "job-1", type: "emails" })).rejects.toThrow(/403/);
    expect(paths(fetchMock)).toEqual(["/api1/jobs/job-1"]);
  });

  it("refuses a record whose jnid does not match", async () => {
    const job = clientWith({ job: { jnid: "other" } });
    await expect(job.client.listJobNotes({ jnid: "job-1", type: "emails" })).rejects.toThrow(/invalid job record/);
    const contact = clientWith({ jobStatus: 404, contact: { jnid: "other" } });
    await expect(contact.client.listJobNotes({ jnid: "con-1", type: "emails" })).rejects.toThrow(/invalid contact record/);
    expect(paths(contact.fetchMock)).not.toContain("/api1/activities");
  });
});

describe("who reads emails", () => {
  const readonly: AppConfig = { ...config, permissionProfile: "readonly", allowedTools: [...READONLY_TOOLS], allowlistOverride: false };

  it("a readonly connection reads emails through jobnimbus_list_job_notes", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api1/jobs/job-1") return json(JOB);
      if (url.pathname === "/api1/activities") return json({ count: 1, activity: [email(received("Hello"))] });
      throw new Error(`unexpected ${url.pathname}`);
    });
    const server = createServer(readonly, fetchMock);
    const client = new Client({ name: "emails-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const tools = await client.listTools();
      const tool = tools.tools.find((t) => t.name === "jobnimbus_list_job_notes");
      expect(tool?.title).toBe("List all notes or the emails of a JobNimbus job");
      expect(JSON.stringify(tool?.inputSchema)).toContain("emails");
      const answer = await client.callTool({ name: "jobnimbus_list_job_notes", arguments: { jnid: "job-1", type: "emails" } });
      expect(answer.isError).toBeFalsy();
      expect(JSON.stringify(answer.content)).toContain("Hello");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("a readonly connection still cannot open an Email Attachment file", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api1/jobs/job-1") return json({ jnid: "job-1", number: "9042", name: "18 Harbor Lane", is_active: true });
      if (url.pathname === "/api1/files") return json({ count: 1, files: [{ jnid: "file-1", filename: "attached.pdf", content_type: "application/pdf", size: 1_000, record_type_name: "Email Attachment", is_private: false, is_active: true, date_created: 1, primary: { id: "job-1", type: "job" } }] });
      throw new Error(`unexpected ${url.pathname}`);
    });
    const client = new JobNimbusClient(loadConfig({ JOBNIMBUS_API_KEY: "emails-test-secret", OPS_MCP_PROFILE: "readonly" }), fetchMock);
    await expect(client.getJobFile({ job_jnid: "job-1", file_jnid: "file-1" })).rejects.toThrow(/finance access/);
    expect(paths(fetchMock)).not.toContain("/api1/files/file-1");
  });
});

/** Linear parsing time and the Latin-1 HTML codes. Invented emails only. */
describe("long notes parse in linear time", () => {
  const fastest = (note: string) => {
    let best = Infinity;
    for (let i = 0; i < 5; i++) { const start = performance.now(); parseEmail(note); best = Math.min(best, performance.now() - start); }
    return best;
  };

  it("parses a 200 KB note of </b> lines in under 20 ms", () => {
    const note = `<b>s${"</b>\n".repeat(40_000)}end`;
    expect(note.length).toBeGreaterThan(200_000);
    expect(fastest(note)).toBeLessThan(20);
    expect(parseEmail(note)).toMatchObject({ direction: null, cut: null, shortened: true });
  });

  it("parses a 200 KB sender line of spaces or brackets in under 20 ms", () => {
    for (const filler of [" ", "( ", "(a) "]) {
      const note = `<b>s</b>\nbody\nEmail sent to:${filler.repeat(Math.ceil(200_000 / filler.length))}x`;
      expect(fastest(note)).toBeLessThan(20);
      expect(parseEmail(note)).toMatchObject({ direction: "sent", text: "body", person: { email: null } });
    }
  });

  it("keeps the meaning of the email format", () => {
    // The subject ends at the first </b> followed by a line break.
    expect(parseEmail(`<b>a</b>b</b>\ntext\nEmail sent to: Ann (a@example.com)`)).toMatchObject({ subject: "a</b>b", text: "text" });
    expect(parseEmail(`<b>Hi</b>\nEmail received from: Ann (a@example.com)`)).toMatchObject({ direction: "received", subject: "Hi", text: "", cut: false });
    // The sender line must be the last line, and the subject's </b> must come before it.
    expect(parseEmail(`<b>Hi</b>\nEmail sent to: Ann (a@example.com)\nmore`).direction).toBeNull();
    expect(parseEmail(`<b>Hi\nEmail sent to: Ann </b>`).direction).toBeNull();
    expect(parseEmail(`<b>Hi</b> text\nEmail sent to: Ann (a@example.com)`).direction).toBeNull();
    // Name and address: the last brackets, at the end; spaces around them do not count.
    expect(parseEmail(sent("t", "  Ann  Lee   (a@example.com)  ")).person).toEqual({ name: "Ann Lee", email: "a@example.com" });
    expect(parseEmail(sent("t", "Ann (Office) (a@example.com)")).person).toEqual({ name: "Ann (Office)", email: "a@example.com" });
    expect(parseEmail(sent("t", "Ann (a@example.com) x")).person).toEqual({ name: "Ann (a@example.com) x", email: null });
    expect(parseEmail(sent("t", "Ann (a) b)")).person).toEqual({ name: "Ann (a) b)", email: null });
    expect(parseEmail(sent("t", "a@example.com")).person).toEqual({ name: "a@example.com", email: null });
  });
});

describe("Latin-1 HTML codes", () => {
  const char = (code: number) => String.fromCharCode(code);
  const text = (body: string) => parseEmail(received(body)).text;

  it.each([
    ["eacute", 0xe9], ["Eacute", 0xc9], ["ntilde", 0xf1], ["Ntilde", 0xd1], ["uuml", 0xfc], ["Uuml", 0xdc], ["aacute", 0xe1],
    ["oacute", 0xf3], ["iacute", 0xed], ["uacute", 0xfa], ["ccedil", 0xe7], ["szlig", 0xdf], ["euro", 0x20ac], ["deg", 0xb0],
    ["frac12", 0xbd], ["frac14", 0xbc], ["frac34", 0xbe], ["iexcl", 0xa1], ["iquest", 0xbf], ["sup2", 0xb2], ["Agrave", 0xc0],
    ["times", 0xd7], ["agrave", 0xe0], ["divide", 0xf7], ["yuml", 0xff], ["plusmn", 0xb1], ["cent", 0xa2], ["pound", 0xa3],
  ])("shows &%s; as its letter or sign", (name, code) => {
    expect(text(`a &${name}; b`)).toBe(`a ${char(code)} b`);
  });

  it("decodes names, subjects and text alike, and an accented name keeps its accent", () => {
    const parsed = parseEmail(received("Thanks, Jos&eacute;", "Jos&eacute; Pe&ntilde;a (jp@example.com)", "Quote for Ren&eacute;e"));
    expect(parsed.person).toEqual({ name: `Jos${char(0xe9)} Pe${char(0xf1)}a`, email: "jp@example.com" });
    expect(parsed.subject).toBe(`Quote for Ren${char(0xe9)}e`);
    expect(parsed.text).toBe(`Thanks, Jos${char(0xe9)}`);
  });

  it("shows the named codes in plain ASCII, in any case", () => {
    expect(text("&copy; &reg; &middot; &AMP; &Nbsp;x")).toBe("(c) (R) * & x");
    expect(text("soft&shy;hyphen")).toBe("softhyphen");
  });

  it("leaves unknown codes, wrong case and codes without a semicolon raw, in one pass", () => {
    expect(text("&bogus; &frac15; &EACUTE; &Euro; &eacute &ntildes;")).toBe("&bogus; &frac15; &EACUTE; &Euro; &eacute &ntildes;");
    expect(text("&amp;eacute; &amp;frac12;")).toBe("&eacute; &frac12;");
    expect(text("&toString; &constructor; &__proto__;")).toBe("&toString; &constructor; &__proto__;");
  });
});
