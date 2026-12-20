import { describe, expect, it } from "vitest";
import { DRAFT_TTL_MS, STORED_DRAFT_ID_PATTERN } from "../src/podium/draft-store.js";
import { PodiumApiError } from "../src/podium/errors.js";
import { memoryAudit, memoryDraftStore } from "../src/demo/podium-wiring.js";

/** The demo's draft store and write log follow the same rules as the remote server's (src/podium/draft-store.ts, src/remote/audit.ts). */

const START = Date.UTC(2026, 11, 16, 15, 30);
const iso = (ms: number) => new Date(ms).toISOString();

describe("demo draft store", () => {
  function store() {
    let now = START;
    return { drafts: memoryDraftStore(() => now), wait: (ms: number) => { now += ms; } };
  }

  it("keeps a draft under a random id until it expires", async () => {
    const { drafts, wait } = store();
    const draft = { body: "Hello" };
    const { id, expires_at } = await drafts.create("podium_send_message", draft);
    expect(id).toMatch(STORED_DRAFT_ID_PATTERN);
    expect(expires_at).toBe(iso(START + DRAFT_TTL_MS));
    draft.body = "changed after saving";
    expect(await drafts.load("podium_send_message", id)).toEqual({ state: "ready", draft: { body: "Hello" }, expires_at });
    expect(await drafts.peek("podium_send_message", id)).toEqual({ state: "ready", expires_at });
    wait(DRAFT_TTL_MS);
    expect(await drafts.load("podium_send_message", id)).toEqual({ state: "expired", expires_at });
    expect(await drafts.peek("podium_send_message", id)).toEqual({ state: "expired", expires_at });
    expect(await drafts.consume("podium_send_message", id)).toBe(false);
    // A new draft deletes the expired ones.
    await drafts.create("podium_send_message", {});
    expect(await drafts.load("podium_send_message", id)).toEqual({ state: "not_found" });
  });

  it("can be used once, also by two calls at the same time", async () => {
    const { drafts, wait } = store();
    const { id } = await drafts.create("podium_send_message", { body: "Hello" });
    wait(1_000);
    expect(await Promise.all([drafts.consume("podium_send_message", id), drafts.consume("podium_send_message", id)])).toEqual([true, false]);
    expect(await drafts.load("podium_send_message", id)).toEqual({ state: "used", used_at: iso(START + 1_000) });
    expect(await drafts.peek("podium_send_message", id)).toEqual({ state: "used", used_at: iso(START + 1_000) });
  });

  it("belongs to one tool", async () => {
    const { drafts } = store();
    const { id } = await drafts.create("podium_update_contact", {});
    expect(await drafts.load("podium_send_message", id)).toEqual({ state: "not_found" });
    expect(await drafts.peek("podium_send_message", id)).toEqual({ state: "other" });
    expect(await drafts.consume("podium_send_message", id)).toBe(false);
    expect(await drafts.peek("podium_send_message", "pd_unknown")).toEqual({ state: "not_found" });
  });
});

describe("demo write log", () => {
  function log() {
    let now = START;
    return { ...memoryAudit(() => now), wait: (ms: number) => { now += ms; } };
  }
  const SEND = "podium_send_message";

  it("records a write before it runs and its outcome after", async () => {
    const { audit, findRecentWrite, draftLog, wait } = log();
    const result = await audit(SEND, "target-1", async () => {
      expect(await findRecentWrite(SEND, "target-1", 60_000)).toEqual({ started_at: iso(START), outcome: "pending" });
      expect(await draftLog.find("pd_1")).toEqual({ kind: "send", outcome: "pending", started_at: iso(START), at: iso(START) });
      wait(2_000);
      return "sent";
    }, undefined, "pd_1");
    expect(result).toBe("sent");
    expect(await draftLog.find("pd_1")).toEqual({ kind: "send", outcome: "ok", started_at: iso(START), at: iso(START + 2_000) });
  });

  it("looks back only over the window, and at the latest write of that action and target", async () => {
    const { audit, findRecentWrite, wait } = log();
    await audit(SEND, "target-1", async () => 1);
    // Both sends fit the lookup window, with the second past the repeat block.
    const window = 20 * 60_000;
    const gap = 16 * 60_000;
    wait(gap);
    await audit(SEND, "target-1", async () => 2);
    expect(await findRecentWrite(SEND, "target-1", window)).toEqual({ started_at: iso(START + gap), outcome: "ok" });
    expect(await findRecentWrite(SEND, "target-2", window)).toBeNull();
    expect(await findRecentWrite("podium_create_contact", "target-1", window)).toBeNull();
    wait(window + 1);
    expect(await findRecentWrite(SEND, "target-1", window)).toBeNull();
  });

  it("does not count a failed write, but does count one whose outcome is unknown", async () => {
    const { audit, findRecentWrite, draftLog } = log();
    await expect(audit(SEND, "target-1", async () => { throw new PodiumApiError("no", 400); }, undefined, "pd_1")).rejects.toThrow("no");
    expect(await findRecentWrite(SEND, "target-1", 60_000)).toBeNull();
    expect(await draftLog.find("pd_1")).toMatchObject({ outcome: "failed" });
    await expect(audit(SEND, "target-1", async () => { throw new PodiumApiError("lost", undefined, undefined, true); })).rejects.toThrow("lost");
    expect(await findRecentWrite(SEND, "target-1", 60_000)).toMatchObject({ outcome: "unconfirmed" });
  });

  it("refuses a second write under the same draft, and one whose draft was cancelled", async () => {
    const { audit, draftLog, findRecentWrite } = log();
    let runs = 0;
    const write = async () => { runs += 1; };
    await audit(SEND, "target-1", write, undefined, "pd_1");
    await expect(audit(SEND, "target-1", write, undefined, "pd_1")).rejects.toThrow(/was not sent/);
    await draftLog.recordCancel("pd_2");
    expect(await draftLog.find("pd_2")).toEqual({ kind: "cancel", at: iso(START) });
    expect(await findRecentWrite(SEND, "pd_2", 60_000)).toBeNull();
    await expect(audit(SEND, "target-2", write, undefined, "pd_2")).rejects.toThrow(/was not sent/);
    await expect(draftLog.recordCancel("pd_1")).rejects.toThrow();
    expect(runs).toBe(1);
    expect(await draftLog.find("pd_3")).toBeNull();
  });
});
