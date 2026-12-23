import { expect, it } from "vitest";
import { createDemoPodiumClient } from "../src/demo/podium-wiring.js";
import { message, podiumProvider } from "./support/podium-sends.js";

const phone = message.to;
const email = "nora@example.com";
const input = { name: "Nora Sample", phone, location_uids: [message.location_uid] };
const both = { ...input, email: "Nora@example.com", address: { city: "Maple Hollow" } };
const contact = {
  uid: "pc1", name: "Nora", locations: [{ uid: "office" }], address: { city: "Birchville" },
  channels: [{ type: "phone", identifier: phone }, { type: "email", identifier: email }],
};
const missing = () => Response.json({ code: "resource_not_found" }, { status: 404 });
const found = (data: unknown = contact) => Response.json({ data });

function fixture() {
  const reads: string[] = [];
  const writes: unknown[] = [];
  const provider = {
    lookup: (_id: string): Response => found(),
    fetch: (async (url, init) => {
      if (init?.method === "POST") {
        writes.push(JSON.parse(String(init.body)));
        return Response.json({ data: { uid: "pc1" } }, { status: 202 });
      }
      const id = decodeURIComponent(String(url).split("/").pop()!);
      reads.push(id);
      return provider.lookup(id);
    }) as typeof fetch,
  };
  const client = createDemoPodiumClient(provider.fetch, 1000);
  async function draft(fields = both) {
    const result = await client.createContact(fields);
    if (!("draft_id" in result)) throw new Error("Missing draft.");
    return { result, approve: { confirm: true, draft_id: result.draft_id } };
  }
  return { client, draft, reads, writes, provider };
}

it("checks both channels twice and submits only the approved proposal, once", async () => {
  const { client, draft, reads, writes } = fixture();
  const { result, approve } = await draft();
  expect(result).toMatchObject({
    matched_by: ["phone", "email"], before: { uid: "pc1", name: "Nora", address: { city: "Birchville" }, location_uids: ["office"] },
    after: { ...both, email },
  });
  await expect(client.createContact({ ...approve, name: "Changed" })).rejects.toThrow(/only/);
  await expect(client.createContact({ confirm: true })).rejects.toThrow(/draft_id/);
  await expect(client.createContact({ ...both, draft_id: approve.draft_id })).rejects.toThrow(/Omit/);
  await expect(client.updateContact(approve)).rejects.toThrow(/no draft/);
  await expect(createDemoPodiumClient(async () => found(), 1000).createContact(approve)).rejects.toThrow(/no draft/);
  expect(writes).toEqual([]);
  expect(await client.createContact(approve)).toMatchObject({ status: "accepted", verified: false });
  await expect(client.createContact(approve)).rejects.toThrow(/already used/);
  expect(reads).toEqual([phone, email, phone, email]);
  expect(writes).toEqual([{ name: both.name, phoneNumber: phone, email, locations: input.location_uids, address: both.address }]);
});

it.each(["phone", "email"])("shows the one %s match and the channel to be added", async (field) => {
  const { provider, draft, writes } = fixture();
  const channel = contact.channels.find(c => c.type === field)!;
  provider.lookup = id => id === channel.identifier ? found({ ...contact, channels: [channel] }) : missing();
  expect((await draft()).result).toMatchObject({ matched_by: [field], before: { uid: "pc1" }, after: { phone, email } });
  expect(writes).toEqual([]);
});

const noAddress = () => found({ ...contact, address: null });
it.each([
  ["partial HTTP response", () => found(), () => Response.json({ data: contact }, { status: 206 })],
  ["unrecognized address", noAddress, () => found({ ...contact, address: { street: "Fictional Lane" } })],
  ["empty address", noAddress, () => found({ ...contact, address: {} })],
] as const)("rejects %s even when both lookups agree", async (_, initial, answer) => {
  const { client, provider, draft, writes } = fixture();
  provider.lookup = initial;
  const { approve } = await draft();
  provider.lookup = answer;
  await expect(client.createContact(approve)).rejects.toThrow(/incomplete/i);
  await expect(draft()).rejects.toThrow(/incomplete/i);
  expect(writes).toEqual([]);
});

it.each([{ data: contact }, contact])("rejects a not-found response carrying contact data at preview and confirmation %#", async record => {
  const { client, provider, draft, writes } = fixture();
  provider.lookup = missing;
  const { approve } = await draft();
  provider.lookup = () => Response.json({ code: "resource_not_found", ...record }, { status: 404 });
  await expect(client.createContact(approve)).rejects.toThrow(/lookup failed/i);
  await expect(draft()).rejects.toThrow(/lookup failed/i);
  expect(writes).toEqual([]);
});

it.each([
  ["conflict", () => found({ ...contact, uid: "pc2" })],
  ["inconsistent", () => found({ ...contact, name: "Different" })],
  ["wrong channel", () => found({ ...contact, channels: contact.channels.slice(0, 1) })],
  ["truncated", () => found({ ...contact, channels: Array(22).fill(contact.channels[1]) })],
  ["malformed phone", () => found({ ...contact, channels: [{ type: "phone", identifier: "bad" + phone }, contact.channels[1]] })],
  ["missing UID", () => found({ ...contact, uid: null })],
  ["partial", () => found({ uid: "pc1" })],
  ["empty", () => new Response("")],
  ["contradictory absence", missing],
  ["route", () => Response.json({ code: "route_not_found" }, { status: 404 })],
  ["denied", () => new Response("", { status: 403 })],
] as const)("refuses a second lookup with %s at preview and confirmation", async (_, answer) => {
  const { client, provider, draft, writes } = fixture();
  const { approve } = await draft();
  provider.lookup = id => id === phone ? found() : answer();
  await expect(draft()).rejects.toThrow();
  await expect(client.createContact(approve)).rejects.toThrow();
  expect(writes).toEqual([]);
});

it.each([
  ["appeared", missing, found],
  ["disappeared", found, missing],
  ["identity", found, () => found({ ...contact, uid: "pc2" })],
  ["address", found, () => found({ ...contact, address: null })],
  ["name", found, () => found({ ...contact, name: "Different" })],
  ["locations", found, () => found({ ...contact, locations: [] })],
] as const)("blocks a changed match (%s)", async (_, first, second) => {
  const { client, provider, draft, writes } = fixture();
  provider.lookup = () => first();
  const { approve } = await draft();
  provider.lookup = () => second();
  const blocked = await client.createContact(approve);
  expect(blocked).toMatchObject({ status: "blocked_changed_since_draft" });
  expect(blocked).not.toHaveProperty("draft_id");
  expect(writes).toEqual([]);
});

it("consumes one demo draft once with overlapping rechecks", async () => {
  const p = podiumProvider();
  const client = createDemoPodiumClient(async (url, init) => {
    const response = await p.fetch(url, init);
    return init?.method === "GET" ? missing() : response;
  }, 1000);
  const draft = await client.createContact(input);
  if (!("draft_id" in draft)) throw new Error("Missing draft.");
  const confirm = () => client.createContact({ confirm: true, draft_id: draft.draft_id });
  p.overlap();
  const results = await Promise.allSettled([confirm(), confirm()]);
  expect(p.arrivals).toBe(2);
  expect(results.map(r => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  expect(p.posts).toEqual(["/v4/contacts"]);
});
