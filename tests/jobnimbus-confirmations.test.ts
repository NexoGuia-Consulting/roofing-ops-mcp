import { JobNimbusClient } from "../src/jobnimbus/client.js";
import { CONFIRMATION_TTL_MS, localConfirmations } from "../src/jobnimbus/confirmations.js";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { expect, it } from "vitest";
import { createServer } from "../src/server.js";
import { operations, provider } from "./support/confirmations.js";

it.each(operations)("one local server reserves $action before writing", async ({ tool, args, read, write, action }) => {
  const p = provider();
  const server = createServer(p.config, p.fetchMock);
  const client = new Client({ name: "confirmation-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    const call = async (extra = {}) => {
      const result = await client.callTool({ name: tool, arguments: { ...args, ...extra } });
      const text = (result.content as { text: string }[])[0]!.text;
      return result.isError ? { error: text } : JSON.parse(text);
    };
    const draft = await call();
    expect(draft.draft_id, JSON.stringify(draft)).toBeTruthy();
    const confirm = () => call({ confirm: true, draft_id: draft.draft_id });
    p.overlap(read);
    const results = await Promise.all([confirm(), confirm()]);
    expect(p.arrivals()).toBe(2);
    expect(p.writes).toEqual([write]);
    expect(results.filter((r) => r.status === (action.startsWith("create") ? "created" : "updated"))).toHaveLength(1);
    expect(results.filter((r) => r.error?.includes("already used"))).toHaveLength(1);
    await confirm();
    expect(p.writes).toEqual([write]);
  } finally {
    await client.close();
    await server.close();
  }
});

const contact = operations[0].args;

it("rejects a legacy fingerprint, a fabricated id and a draft from a previous local server", async () => {
  const p = provider();
  const client = new JobNimbusClient(p.config, p.fetchMock);
  const draft = await client.createContact(contact) as { draft_id: string };
  const id = draft.draft_id;
  const confirm = { ...contact, confirm: true, draft_id: id };
  await expect(client.createContact({ ...confirm, draft_id: id.slice(0, 9) })).rejects.toThrow(/older draft/);
  await expect(client.createContact({ ...confirm, draft_id: id.slice(0, 10) + "0".repeat(32) })).rejects.toThrow(/invalid/);
  const restarted = new JobNimbusClient(p.config, p.fetchMock);
  await expect(restarted.createContact(confirm)).rejects.toThrow(/invalid/);
  expect(p.writes).toEqual([]);
});

it("expires at the 15-minute boundary and allows a fresh identical draft", async () => {
  const p = provider();
  let now = 0;
  const client = new JobNimbusClient(p.config, p.fetchMock, {}, localConfirmations(() => now));
  const draft = await client.createContact(contact) as { draft_id: string };
  const confirm = (draft_id: string) => client.createContact({ ...contact, confirm: true, draft_id });
  now = CONFIRMATION_TTL_MS;
  await expect(confirm(draft.draft_id)).rejects.toThrow(/expired/);
  expect(p.writes).toEqual([]);
  const next = await client.createContact(contact) as { draft_id: string };
  expect(next.draft_id).not.toBe(draft.draft_id);
  now += CONFIRMATION_TTL_MS - 1;
  expect((await confirm(next.draft_id)).status).toBe("created");
  expect(p.writes).toEqual([operations[0].write]);
});

it("never reuses an authorization after a lost response, even if duplicate reads are stale", async () => {
  const p = provider();
  let attempts = 0;
  const client = new JobNimbusClient(p.config, async (input, init) => {
    if (init?.method !== "POST") return p.fetchMock(input, init);
    attempts++;
    throw new Error("Connection lost");
  });
  const draft = await client.createContact(contact) as { draft_id: string };
  const confirm = () => client.createContact({ ...contact, draft_id: draft.draft_id, confirm: true });
  await expect(confirm()).rejects.toMatchObject({ writeOutcomeUnknown: true });
  await expect(confirm()).rejects.toThrow(/already used/);
  expect(attempts).toBe(1);
});
