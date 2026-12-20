import { expect, it } from "vitest";
import { PodiumClient, REPEAT_SEND_WINDOW_MS } from "../src/podium/client.js";
import { createDemoPodiumClient, memoryAudit, memoryDraftStore } from "../src/demo/podium-wiring.js";
import { message, podiumProvider } from "./support/podium-sends.js";

it.each([[false, false], [true, false], [false, true]])("reserves equivalent demo sends across card and text drafts (%s, %s)", async (cardFlag, textFlag) => {
  const p = podiumProvider();
  const client = createDemoPodiumClient(p.fetch, 1000);
  const card = await client.previewMessage({ ...message, open_in_inbox: cardFlag });
  const text = await client.sendMessage({ ...message, open_in_inbox: textFlag });
  if (!("draft_id" in text) || !text.draft_id || !card.draft_id) throw new Error("Missing draft.");
  expect(card.draft_id).not.toBe(text.draft_id);
  p.overlap();
  const results = await Promise.all([card.draft_id, text.draft_id].map((draft_id) => client.sendMessage({ confirm: true, draft_id })));
  expect(p.arrivals).toBe(2);
  expect(p.posts).toEqual(["/v4/messages"]);
  expect(results.map((r) => r.status).sort()).toEqual(["blocked_already_sent", "sent_to_podium"]);
});

it("does not reserve a cancelled draft or block a different recipient", async () => {
  const p = podiumProvider();
  const client = createDemoPodiumClient(p.fetch, 1000);
  const cancelled = await client.previewMessage(message);
  expect(await client.cancelMessageDraft(cancelled.draft_id!)).toMatchObject({ state: "cancelled" });
  const confirm = (draft_id: string) => client.sendMessage({ confirm: true, draft_id });
  await expect(confirm(cancelled.draft_id!)).rejects.toThrow(/already used/);
  expect(p.posts).toEqual([]);
  const a = await client.previewMessage(message);
  const b = await client.previewMessage({ ...message, to: "+15555550101" });
  p.overlap();
  const results = await Promise.all([confirm(a.draft_id!), confirm(b.draft_id!)]);
  expect(results.map((r) => r.status)).toEqual(["sent_to_podium", "sent_to_podium"]);
  expect(p.posts).toHaveLength(2);
});

it("retains an unknown send through the inclusive window and allows a new draft afterwards", async () => {
  let now = Date.now();
  const p = podiumProvider();
  const client = createDemoPodiumClient(p.fetch, 1000, () => now);
  async function send() {
    const draft = await client.previewMessage(message);
    return client.sendMessage({ confirm: true, draft_id: draft.draft_id! });
  }
  p.loseResponse = true;
  await expect(send()).rejects.toMatchObject({ writeOutcomeUnknown: true });
  p.loseResponse = false;
  now += REPEAT_SEND_WINDOW_MS;
  expect(await send()).toMatchObject({ status: "blocked_already_sent", earlier_send: { outcome: "unconfirmed" } });
  expect(p.posts).toHaveLength(1);
  now += 1;
  expect(await send()).toMatchObject({ status: "sent_to_podium" });
  expect(p.posts).toHaveLength(2);
});

it("sends nothing on demo storage failure", async () => {
  const p = podiumProvider();
  const drafts = memoryDraftStore();
  const client = new PodiumClient({
    ...memoryAudit(), drafts, fetchImplementation: p.fetch, timeoutMs: 1000, maxResponseBytes: 4096,
    tokens: { accessToken: async () => "fictional" }, store: { load: async () => null },
  });
  const draft = await client.previewMessage(message);
  drafts.consume = async () => { throw new Error("Unavailable"); };
  await expect(client.sendMessage({ confirm: true, draft_id: draft.draft_id! })).rejects.toThrow(/could not be marked/);
  expect(p.posts).toEqual([]);
});
