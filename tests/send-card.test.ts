import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import {
  McpUiInitializedNotificationSchema, McpUiInitializeRequestSchema, McpUiSizeChangedNotificationSchema, McpUiUpdateModelContextRequestSchema,
} from "@modelcontextprotocol/ext-apps";
import { SEND_CARD_HTML } from "../src/ui/send-card-view.js";

/**
 * The confirm card of podium_preview_message, its script
 * run against an invented host with a fixed clock and device time zone. The
 * tools and the gating are in remote-podium.test.ts.
 */

const SEND_TOOL = "podium_send_approved_message";
const STATUS_TOOL = "podium_message_draft_status";
const CANCEL_TOOL = "podium_cancel_message_draft";
const DRAFT_ID = `pd_${"a".repeat(22)}`;
/** 8:05 AM in office time (EST); the draft expires at 8:20 AM. */
const NOW = "2026-12-12T13:05:00.000Z";
const EXPIRES = "2026-12-12T13:20:00.000Z";
const CHECK = "Check the conversation in Podium before you send it again.";
const UNKNOWN = "We can't tell if this was sent";

class FakeElement {
  textContent = "";
  hidden = false;
  disabled = false;
  listeners: Record<string, () => void> = {};
  attributes: Record<string, string> = {};
  style = { properties: {} as Record<string, string>, setProperty(name: string, value: string) { this.properties[name] = value; } };
  height = 120.4;
  addEventListener(type: string, listener: () => void) { this.listeners[type] = listener; }
  setAttribute(name: string, value: string) { this.attributes[name] = value; }
  getBoundingClientRect() { return { height: this.height, width: 300 }; }
}

type Message = { jsonrpc: "2.0"; id?: number | string; method?: string; params?: any; result?: any; error?: any };

const PREVIEW = {
  status: "draft_not_sent", draft_id: DRAFT_ID, channel: "phone",
  recipient: { name: "Ana B", address: "+15555550100", source: "podium_contact" },
  location_uid: "11111111-1111-4111-8111-111111111111", text: "Hi Ana,\nsee you <b>Thursday</b> at 9.",
  subject: null, sender_name: null, contact_name: null, open_in_inbox: false, opt_out: "none_recorded",
  expires_at: EXPIRES, expires_at_local: "2026-12-12 08:20 EST", warnings: [], next_step: "PLANTED next_step for the model",
};

interface Device { now?: string; zone?: string }

function openCard({ now = NOW, zone = "America/New_York" }: Device = {}) {
  const script = /<script>([\s\S]*)<\/script>/.exec(SEND_CARD_HTML)![1]!;
  const elements: Record<string, FakeElement> = {};
  for (const [tag, id] of [...SEND_CARD_HTML.matchAll(/<[a-z0-9]+\b[^>]*\bid="([^"]+)"[^>]*>/g)].map((match) => [match[0], match[1]!] as const)) {
    elements[id] = new FakeElement();
    elements[id].hidden = / hidden[ >]/.test(tag);
  }
  const root = new FakeElement();
  const sent: Message[] = [];
  const parent = { postMessage: (message: Message) => sent.push(structuredClone(message)) };
  let onMessage: (event: { source: unknown; data: unknown }) => void = () => undefined;
  let onVisibility: () => void = () => undefined;
  let clock = Date.parse(now);
  const timers: Array<{ at: number; run: () => void } | null> = [];
  const observed: Array<{ element: unknown; notify: () => void }> = [];
  const document = {
    documentElement: root,
    visibilityState: "visible",
    addEventListener: (type: string, listener: () => void) => { if (type === "visibilitychange") onVisibility = listener; },
    getElementById: (id: string) => {
      if (!elements[id]) throw new Error(`no element ${id}`);
      return elements[id];
    },
  };
  runInNewContext(script, {
    window: { parent, addEventListener: (_type: string, listener: typeof onMessage) => { onMessage = listener; } },
    document,
    // The device's clock and time zone, not this machine's.
    Date: { now: () => clock, parse: Date.parse },
    Intl: { DateTimeFormat: class { constructor(locale: string, options: Intl.DateTimeFormatOptions) { return new Intl.DateTimeFormat(locale, { ...options, timeZone: options.timeZone ?? zone }); } } },
    ResizeObserver: class {
      constructor(private readonly notify: () => void) {}
      observe(element: unknown) { observed.push({ element, notify: this.notify }); }
    },
    setTimeout: (run: () => void, ms: number) => timers.push({ at: clock + ms, run }),
    clearTimeout: (timer: number) => { timers[timer - 1] = null; },
  });
  const deliver = (data: unknown, source: unknown = parent) => onMessage({ source, data });
  const calls = (name: string) => sent.filter((message) => message.method === "tools/call" && message.params.name === name);
  const answered = new Set<unknown>();
  const answer = (name: string, reply: Partial<Message>, index = -1) => {
    const { id } = calls(name).at(index)!;
    // The card ignores a second answer to one request, so a test that gives one proves nothing.
    if (answered.has(id)) throw new Error(`${name} request ${id} was already answered`);
    answered.add(id);
    deliver({ jsonrpc: "2.0", id, ...reply });
  };
  const card = {
    elements, root, sent, deliver, observed,
    /** Moves the device's clock on and runs the timers that are due. */
    wait: (seconds: number) => {
      clock += seconds * 1000;
      for (let index = 0; index < timers.length; index += 1) {
        const timer = timers[index];
        if (timer && timer.at <= clock) { timers[index] = null; timer.run(); }
      }
    },
    show: (state: "visible" | "hidden") => { document.visibilityState = state; onVisibility(); },
    text: (id: string) => elements[id]!.textContent,
    visible: (id: string) => !elements[id]!.hidden,
    /** What the person reads: the title, then the line under the message. */
    says: () => [elements.title!.textContent, elements.detail!.hidden ? "" : elements.detail!.textContent],
    /** A person's press: nothing happens on a hidden or disabled button. */
    press: (id: "send" | "cancel") => {
      if (!elements.actions!.hidden && !elements[id]!.disabled) elements[id]!.listeners.click!();
    },
    calls, answer,
    sends: () => calls(SEND_TOOL),
    asks: () => calls(STATUS_TOOL).length,
    /** The server's answer about the draft (to the last question, or to the one at `index`). */
    state: (state: string, at: string | null = null, index = -1) => answer(STATUS_TOOL, { result: { content: [], structuredContent: { state, at } } }, index),
    /** The server's answer to a press of Send. */
    sendAnswer: (structuredContent: Record<string, unknown>, isError = false) => answer(SEND_TOOL, { result: { isError, content: [{ type: "text", text: "PLANTED error text" }], structuredContent } }),
    notes: () => sent.filter((message) => message.method === "ui/update-model-context").map((message) => message.params.content[0].text as string),
  };
  return card;
}

type Card = ReturnType<typeof openCard>;

const result = (preview: Record<string, unknown> = {}) => ({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { content: [{ type: "text", text: "Draft ready" }], structuredContent: { ...PREVIEW, ...preview } } });

/** The card with its draft on screen, its question to the server not answered yet. */
function drawnCard(preview: Record<string, unknown> = {}, { notes = true, ...device }: Device & { notes?: boolean } = {}) {
  const card = openCard(device);
  card.deliver({
    jsonrpc: "2.0", id: card.sent[0]!.id,
    result: {
      protocolVersion: "2026-01-26", hostInfo: { name: "Invented host", version: "9" }, hostCapabilities: notes ? { updateModelContext: { text: {} } } : {},
      hostContext: { theme: "dark", styles: { variables: { "--color-text-primary": "#eee" } }, safeAreaInsets: { top: 4, right: 0, bottom: 8, left: 0 } },
    },
  });
  card.deliver(result(preview));
  return card;
}

/** The card with Send and Cancel: the server said that the draft waits. */
function readyCard(preview: Record<string, unknown> = {}, options: Device & { notes?: boolean } = {}) {
  const card = drawnCard(preview, options);
  card.state("waiting");
  return card;
}

/** No buttons, no deadline, and a press that still reaches a button calls nothing. */
function expectClosed(card: Card) {
  expect([card.visible("actions"), card.visible("expires-row"), card.visible("skeleton")]).toEqual([false, false, false]);
  const before = card.sent.length;
  card.press("send");
  card.press("cancel");
  expect(card.sent).toHaveLength(before);
}

describe("the Podium message card", () => {
  it("has no external origin and never inserts text as HTML", () => {
    expect(SEND_CARD_HTML).not.toMatch(/https?:|src=|href=|@import|innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/);
    expect(Buffer.byteLength(SEND_CARD_HTML)).toBeLessThan(22_000);
  });

  it("opens with the handshake of the MCP Apps spec, the host's theme and its height", () => {
    const opening = openCard();
    expect(opening.sent).toHaveLength(1);
    expect(McpUiInitializeRequestSchema.safeParse(opening.sent[0]).success).toBe(true);
    expect(opening.visible("skeleton")).toBe(true);
    expect(opening.visible("actions")).toBe(false);

    const card = readyCard();
    expect(McpUiInitializedNotificationSchema.safeParse(card.sent[1]).success).toBe(true);
    const sizes = card.sent.filter((message) => message.method === "ui/notifications/size-changed");
    expect(sizes.length).toBeGreaterThan(0);
    for (const size of sizes) expect(McpUiSizeChangedNotificationSchema.safeParse(size).success).toBe(true);
    expect(card.root.attributes["data-theme"]).toBe("dark");
    expect(card.root.style.properties).toMatchObject({ "--color-text-primary": "#eee", "padding-top": "4px", "padding-bottom": "8px" });
  });

  it("shows the recipient and the exact text at once, and Send and Cancel only when the server says that the draft waits", () => {
    const card = drawnCard();
    expect(card.visible("skeleton")).toBe(false);
    expect(card.text("to")).toBe("Ana B, (555) 555-0100");
    // Set as text, so markup in it is shown, not run.
    expect(card.text("text")).toBe(PREVIEW.text);
    expect([card.text("title"), card.visible("actions")]).toEqual(["Text message", false]);
    expect(card.calls(STATUS_TOOL).map((call) => call.params.arguments)).toEqual([{ draft_id: DRAFT_ID }]);
    card.state("waiting");
    expect(card.says()).toEqual(["Send this text message?", ""]);
    expect(card.text("send")).toBe("Send text");
    expect([card.visible("actions"), card.visible("expires-row")]).toEqual([true, true]);
    expect(["subject-row", "sender-row", "contact-row", "inbox-row", "warning"].map(card.visible)).toEqual([false, false, false, false, false]);
    expect(card.sends()).toEqual([]);
  });

  it("shows everything else the customer or the contact record would get: subject, sender, a saved name, warnings in its own words", () => {
    const card = readyCard({
      channel: "email", recipient: { name: null, address: "ana@example.com", source: "new_recipient" }, opt_out: "not_checked",
      subject: "Your roof", sender_name: "Robin", contact_name: "Ana Maria", open_in_inbox: true, warnings: ["New recipient (new_recipient: true)", "Podium said: code=unauthorized"],
    });
    expect(card.text("title")).toBe("Send this email?");
    expect(card.text("to")).toBe("ana@example.com");
    expect(card.text("send")).toBe("Send email");
    expect([card.text("subject"), card.text("sender"), card.text("contact")]).toEqual(["Your roof", "Robin", "Ana Maria"]);
    expect(card.text("inbox")).toBe("Stays open in Podium");
    expect(["subject-row", "sender-row", "contact-row", "inbox-row", "warning"].map(card.visible)).toEqual([true, true, true, true, true]);
    expect(card.text("warning")).toBe("New recipient, not checked against our records. Make sure the address is right.\nWe couldn't check if this customer asked not to get messages. It is checked again before sending.");
  });

  it("sends only on a press, once, with only the draft_id, and then closes", () => {
    const card = readyCard();
    card.press("send");
    card.press("send");
    card.press("cancel");
    card.elements.send!.listeners.click!();
    card.elements.cancel!.listeners.click!();
    expect(card.sends()).toHaveLength(1);
    expect(card.calls(CANCEL_TOOL)).toEqual([]);
    expect(card.sends()[0]!.params).toEqual({ name: SEND_TOOL, arguments: { draft_id: DRAFT_ID } });
    expect(card.says()).toEqual(["Sending...", ""]);
    card.sendAnswer({ status: "sent_to_podium", note: "PLANTED note", at: "2026-12-12T13:07:34.000Z" });
    expect(card.says()).toEqual(["Text sent", "Sent at 8:07 AM."]);
    expectClosed(card);
    card.elements.send!.listeners.click!();
    expect(card.sends()).toHaveLength(1);
  });

  it("says Cancelled at once and tells the server in the background", () => {
    const card = readyCard();
    card.press("cancel");
    expect(card.says()).toEqual(["Cancelled", "Nothing was sent."]);
    expect(card.calls(CANCEL_TOOL).map((call) => call.params.arguments)).toEqual([{ draft_id: DRAFT_ID }]);
    card.answer(CANCEL_TOOL, { result: { content: [], structuredContent: { state: "cancelled", at: NOW } } });
    expect(card.says()).toEqual(["Cancelled", "Nothing was sent."]);
    expectClosed(card);
    card.elements.send!.listeners.click!();
    expect(card.sends()).toEqual([]);
  });

  it("closes the spent draft and warns about missing cancellation history", () => {
    const card = readyCard();
    card.press("cancel");
    card.answer(CANCEL_TOOL, { result: { structuredContent: { state: "cancelled", at: NOW, history_recorded: false, next_step: "PLANTED" } } });
    expect(card.says()).toEqual(["Cancelled", "Nothing was sent. Cancellation history is unconfirmed. Check the conversation in Podium before drafting again."]);
    expectClosed(card);
    expect(card.sends()).toEqual([]);
  });

  it("says that it was sent when Cancel came too late, and stays cancelled when the draft had expired", () => {
    const late = readyCard();
    late.press("cancel");
    late.answer(CANCEL_TOOL, { result: { content: [], structuredContent: { state: "sent", at: "2026-12-12T13:07:00.000Z" } } });
    expect(late.says()).toEqual(["Text sent", "Sent at 8:07 AM."]);
    const expired = readyCard();
    expired.press("cancel");
    expired.answer(CANCEL_TOOL, { result: { structuredContent: { state: "expired", at: EXPIRES } } });
    expect(expired.says()).toEqual(["Cancelled", "Nothing was sent."]);
    expectClosed(expired);
  });

  it.each([
    ["an error of the app", (card: Card) => card.answer(CANCEL_TOOL, { error: { code: -32000, message: "PLANTED" } })],
    ["an error of the server", (card: Card) => card.answer(CANCEL_TOOL, { result: { isError: true, content: [{ type: "text", text: "PLANTED" }] } })],
    ["no answer", (card: Card) => card.wait(60)],
  ])("stops saying that nothing was sent when the server does not confirm Cancel (%s), and asks once", (_label, fail) => {
    const cancelled = () => {
      const card = readyCard();
      card.press("cancel");
      expect(card.says()).toEqual(["Cancelled", "Nothing was sent."]);
      fail(card);
      // Another device may have sent the draft since this card last asked.
      expect(card.says()).toEqual(["Cancelled", "Check the conversation in Podium to see if it was sent before."]);
      expect(card.notes().at(-1)).toContain("It is not known whether the message was sent.");
      expect(card.asks()).toBe(2);
      expectClosed(card);
      return card;
    };
    const sent = cancelled();
    sent.state("sent", "2026-12-12T13:06:00.000Z");
    expect(sent.says()).toEqual(["Text sent", "Sent at 8:06 AM."]);
    expect(sent.notes().at(-1)).toContain("Podium accepted the message");
    // The draft still waits on the server: nothing was sent, and this card offers nothing.
    const waiting = cancelled();
    waiting.state("waiting");
    expect(waiting.says()).toEqual(["Cancelled", "Nothing was sent."]);
    expect(waiting.notes().at(-1)).toContain("The user pressed Cancel; nothing was sent.");
    expectClosed(waiting);
  });

  // ---------- the states ----------

  it.each([
    ["sent", "2026-12-12T13:07:34.000Z", ["Text sent", "Sent at 8:07 AM."]],
    ["sending", null, ["Sending...", ""]],
    ["unknown", null, [UNKNOWN, CHECK]],
    ["rejected", null, ["Not sent", "Podium did not accept the message. Ask for a new one in the chat."]],
    ["expired", EXPIRES, ["Not sent", "This message expired at 8:20 AM. Ask for a new one in the chat."]],
    ["expired", null, ["Not sent", "This message expired at 8:20 AM. Ask for a new one in the chat."]],
    ["cancelled", null, ["Cancelled", "Nothing was sent."]],
  ])("draws a card that is %s again without buttons (24 minutes later)", (state, at, says) => {
    const card = drawnCard({}, { now: "2026-12-12T13:31:00.000Z" });
    card.state(state, at);
    expect(card.says()).toEqual(says);
    expect(card.text("text")).toBe(PREVIEW.text);
    expectClosed(card);
  });

  it("names the email in the states of an email", () => {
    const card = drawnCard({ channel: "email" });
    card.state("sent", "2026-12-12T13:07:34.000Z");
    expect(card.text("title")).toBe("Email sent");
  });

  it("offers the buttons when the state does not come in 5 seconds or fails, and a later answer still closes the card", () => {
    const late = drawnCard();
    late.wait(4);
    expect(late.visible("actions")).toBe(false);
    late.wait(1);
    expect([late.visible("actions"), late.text("title")]).toEqual([true, "Send this text message?"]);
    late.state("sent", "2026-12-12T13:07:34.000Z");
    expect(late.text("title")).toBe("Text sent");
    expectClosed(late);
    for (const reply of [{ error: { code: -32000, message: "PLANTED" } }, { result: { isError: true, content: [], structuredContent: { state: "waiting" } } }, { result: { structuredContent: { state: "constructor" } } }]) {
      const failed = drawnCard();
      failed.answer(STATUS_TOOL, reply);
      expect(failed.visible("actions")).toBe(true);
    }
  });

  it("asks again when the page becomes visible and when the draft expires, without polling", () => {
    const card = readyCard();
    card.show("hidden");
    expect(card.asks()).toBe(1);
    card.show("visible");
    expect(card.asks()).toBe(2);
    // The buttons stay while it asks.
    expect(card.visible("actions")).toBe(true);
    card.state("waiting");
    card.wait(14 * 60);
    expect(card.asks()).toBe(2);
    card.wait(62);
    expect(card.asks()).toBe(3);
    card.state("expired", EXPIRES);
    expect(card.says()).toEqual(["Not sent", "This message expired at 8:20 AM. Ask for a new one in the chat."]);
    card.show("visible");
    card.wait(3600);
    expect(card.asks()).toBe(3);

    // Used on another device while this card was open.
    const other = readyCard();
    other.show("visible");
    other.state("sent", "2026-12-12T13:07:34.000Z");
    expect(other.text("title")).toBe("Text sent");
    expectClosed(other);
  });

  it("asks once more when the server was still sending", () => {
    const card = drawnCard();
    card.state("sending", NOW);
    card.wait(30);
    expect(card.asks()).toBe(1);
    card.wait(31);
    expect(card.asks()).toBe(2);
    card.state("sent", NOW);
    expect(card.text("title")).toBe("Text sent");

    // Failed or unanswered, the question must not leave the card on "Sending..." for ever.
    for (const fail of [
      (stuck: Card) => stuck.answer(STATUS_TOOL, { error: { code: -32000, message: "PLANTED" } }),
      (stuck: Card) => stuck.answer(STATUS_TOOL, { result: { isError: true, content: [] } }),
      (stuck: Card) => stuck.wait(5),
    ]) {
      const stuck = drawnCard();
      stuck.state("sending", NOW);
      stuck.wait(61);
      fail(stuck);
      expect(stuck.says()).toEqual([UNKNOWN, CHECK]);
      expectClosed(stuck);
      stuck.show("visible");
      stuck.state("sent", NOW);
      expect(stuck.text("title")).toBe("Text sent");
    }
  });

  it("does not bring the buttons back with an answer from before a press, nor with an older answer after a newer one", () => {
    const pressed = drawnCard();
    pressed.wait(5);
    pressed.press("send");
    pressed.sendAnswer({ status: "unconfirmed" }, true);
    pressed.state("waiting", null, 0);
    expect(pressed.says()).toEqual([UNKNOWN, CHECK]);
    expect(pressed.visible("actions")).toBe(false);

    const during = drawnCard();
    during.wait(5);
    during.press("send");
    during.state("waiting");
    expect(during.says()).toEqual(["Sending...", ""]);
    expect(during.elements.send!.disabled).toBe(true);

    // The state cannot be read after an unknown outcome: no button, unlike a call that the app itself refused.
    const unread = readyCard();
    unread.press("send");
    unread.sendAnswer({ status: "unconfirmed" }, true);
    unread.wait(5);
    expect(unread.says()).toEqual([UNKNOWN, CHECK]);
    expectClosed(unread);

    const card = drawnCard();
    card.show("visible");
    card.state("unknown");
    card.state("waiting", null, 0);
    expect(card.says()).toEqual([UNKNOWN, CHECK]);
    expect(card.visible("actions")).toBe(false);
  });

  it("asks for the state after a refused press: only a waiting draft gives the buttons back", () => {
    const refused = () => {
      const card = readyCard();
      card.press("send");
      card.sendAnswer({ status: "not_sent", note: "PLANTED: no draft with this draft_id" }, true);
      expect([card.text("title"), card.visible("actions"), card.asks()]).toEqual(["Not sent", false, 2]);
      return card;
    };
    const waiting = refused();
    waiting.state("waiting");
    expect(waiting.says()).toEqual(["Send this text message?", "Not sent. Try again in a moment."]);
    waiting.press("send");
    expect(waiting.sends()).toHaveLength(2);

    const sent = refused();
    sent.state("sent", "2026-12-12T13:07:34.000Z");
    expect(sent.says()).toEqual(["Text sent", "Sent at 8:07 AM."]);
    const unread = refused();
    unread.wait(5);
    expect(unread.says()).toEqual(["Not sent", "Check the conversation in Podium before you ask for a new one."]);
    expectClosed(unread);
  });

  it.each([
    ["a repeat", { status: "blocked_already_sent", earlier_send: { started_at: "2026-12-12 08:07 EST", outcome: "ok" }, blocked_until: "2026-12-12 08:23 EST", next_step: "PLANTED" }, false, ["Not sent", "The same message was already sent or tried at 8:07 AM. Check the conversation in Podium before another attempt. The repeat block lasts until 8:23 AM."]],
    ["an uncertain repeat", { status: "blocked_already_sent", earlier_send: { outcome: "unconfirmed" }, blocked_until: "2026-12-12 08:23 EST" }, false, ["Not sent", "The same message was already sent or tried a few minutes ago. Check the conversation in Podium before another attempt. The repeat block lasts until 8:23 AM."]],
    ["a repeat without readable times", { status: "blocked_already_sent", blocked_until: "later" }, false, ["Not sent", "The same message was already sent or tried a few minutes ago. Check the conversation in Podium before another attempt."]],
    ["an opt-out", { status: "not_sent_opted_out", next_step: "PLANTED" }, false, ["Not sent", "This customer asked not to get messages from us."]],
    ["an unknown outcome", { status: "unconfirmed", note: "PLANTED" }, true, [UNKNOWN, CHECK]],
    ["an error without details", {}, true, [UNKNOWN, CHECK]],
    ["an answer the card does not know", { status: "constructor" }, false, [UNKNOWN, CHECK]],
    ["an error marked as sent", { status: "sent_to_podium" }, true, [UNKNOWN, CHECK]],
  ])("never says sent on %s, and closes", (_label, answer, isError, says) => {
    const card = readyCard();
    card.press("send");
    card.sendAnswer(answer, isError);
    expect(card.says()).toEqual(says);
    expectClosed(card);
  });

  it("lets the person press again when the app refused or lost the call, and does not then claim that nothing was sent", () => {
    for (const settle of [(card: Card) => card.state("waiting"), (card: Card) => card.wait(5)]) {
      const card = readyCard();
      card.press("send");
      card.answer(SEND_TOOL, { error: { code: -32000, message: "PLANTED: denied by user" } });
      expect(card.says()).toEqual([UNKNOWN, CHECK]);
      settle(card);
      expect(card.says()).toEqual(["Send this text message?", "We can't tell if the first try went out. Check the conversation in Podium before pressing Send again."]);
      card.press("send");
      expect(card.sends()).toHaveLength(2);
      expect(card.sends()[1]!.params).toEqual(card.sends()[0]!.params);
      // The refusal is about the second press; the first may have sent it.
      card.sendAnswer({ status: "not_sent" }, true);
      expect(card.says()).toEqual([UNKNOWN, CHECK]);
      card.state("waiting");
      card.press("cancel");
      expect(card.says()).toEqual(["Cancelled", "Check the conversation in Podium to see if it was sent before."]);
      card.answer(CANCEL_TOOL, { result: { structuredContent: { state: "cancelled", at: NOW } } });
      expect(card.says()).toEqual(["Cancelled", "Nothing was sent."]);
    }
  });

  it("announces a slow answer, keeps the buttons off, and shows the outcome when it comes, from either side", () => {
    const slow = () => {
      const card = readyCard();
      card.press("send");
      card.wait(60);
      expect(card.asks()).toBe(2);
      expect(card.says()).toEqual(["No answer yet", `If the app is asking for approval, answer it there. If not: ${CHECK}`]);
      card.press("send");
      expect(card.sends()).toHaveLength(1);
      // The app may be asking for approval, so a draft that still waits changes nothing.
      card.state("waiting");
      expect([card.text("title"), card.elements.send!.disabled]).toEqual(["No answer yet", true]);
      return card;
    };
    const answered = slow();
    answered.sendAnswer({ status: "sent_to_podium", at: "2026-12-12T13:07:34.000Z" });
    expect(answered.says()).toEqual(["Text sent", "Sent at 8:07 AM."]);
    const asked = slow();
    asked.show("visible");
    asked.state("sent", "2026-12-12T13:07:34.000Z");
    expect(asked.says()).toEqual(["Text sent", "Sent at 8:07 AM."]);
    asked.sendAnswer({ status: "not_sent" }, true);
    expect(asked.says()).toEqual(["Text sent", "Sent at 8:07 AM."]);
  });

  it("offers no Send for an opted-out customer, a failed preview, a cancelled call, a result without data or a draft without an expiry time", () => {
    const failure = ["Message not ready", "Nothing was sent. The chat explains what is missing."];
    const optedOut = drawnCard({ status: "not_sent_opted_out", draft_id: null, expires_at: null, expires_at_local: null, opt_out: "opted_out" });
    expect(optedOut.says()).toEqual(["Not sent", "This customer asked not to get messages from us."]);
    const noExpiry = drawnCard({ expires_at: undefined });
    expect(noExpiry.says()).toEqual(["This card can't be used anymore", "Check the conversation in Podium to see if it was sent."]);

    // The preview worked but the app gave the card no data: the message may have been sent before.
    const unusable = ["This card can't be used anymore", "Check the conversation in Podium to see if it was sent."];
    const empty = openCard();
    empty.deliver({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { content: [{ type: "text", text: "Draft ready" }] } });
    expect(empty.says()).toEqual(unusable);

    const closed = [optedOut, noExpiry, empty];
    for (const message of [
      { method: "ui/notifications/tool-result", params: { isError: true, content: [{ type: "text", text: "PLANTED: location_uid" }] } },
      { method: "ui/notifications/tool-cancelled", params: { reason: "PLANTED" } },
    ]) {
      const card = openCard();
      card.deliver({ jsonrpc: "2.0", ...message });
      expect(card.says()).toEqual(failure);
      closed.push(card);
    }
    const refused = openCard();
    refused.deliver({ jsonrpc: "2.0", id: refused.sent[0]!.id, error: { code: -32000, message: "PLANTED" } });
    expect(refused.says()).toEqual(unusable);
    for (const card of [...closed, refused]) {
      expectClosed(card);
      card.elements.send!.listeners.click!();
      card.show("visible");
      expect(card.sent.filter((message) => message.method === "tools/call")).toEqual([]);
      // The preview itself already told the model.
      expect(card.notes()).toEqual([]);
    }
  });

  it("never shows an id, a field or tool name, or a text written for the model", () => {
    const shown: string[] = [];
    const read = (card: Card) => { for (const [id, element] of Object.entries(card.elements)) if (id !== "text") shown.push(element.textContent); };
    for (const state of ["waiting", "sent", "sending", "unknown", "rejected", "expired", "cancelled"]) { const card = drawnCard({ warnings: ["PLANTED podium_"] }); card.state(state); read(card); }
    for (const status of ["not_sent", "unconfirmed", "blocked_already_sent", "not_sent_opted_out", "PLANTED"]) {
      const card = readyCard();
      card.press("send");
      card.sendAnswer({ status, note: "PLANTED draft_id", next_step: "PLANTED podium_" }, true);
      read(card);
      card.wait(5);
      read(card);
    }
    expect(shown.length).toBeGreaterThan(100);
    for (const text of shown) expect(text).not.toMatch(/draft_id|uid|podium_|PLANTED|HTTP|pd_/);
    // The words in the page itself, outside its script and style.
    expect(SEND_CARD_HTML.replace(/<(script|style)>[\s\S]*<\/\1>/g, "")).not.toMatch(/draft_id|uid|podium_|Send by/);
  });

  // ---------- the deadline ----------

  it.each([
    ["morning", "2026-12-12T13:20:00.000Z", NOW, "8:20 AM"],
    ["noon", "2026-12-12T17:00:00.000Z", NOW, "12:00 PM"],
    ["midnight", "2026-12-12T05:00:00.000Z", "2026-12-12T05:00:00.000Z", "12:00 AM"],
    ["afternoon", "2026-12-12T20:05:00.000Z", NOW, "3:05 PM"],
    ["summer time", "2026-07-01T12:20:00.000Z", "2026-07-01T12:05:00.000Z", "8:20 AM"],
    ["after midnight, seen the evening before", "2026-12-13T05:10:00.000Z", "2026-12-13T04:55:00.000Z", "Dec 13, 12:10 AM"],
    ["a card drawn the next day", EXPIRES, "2026-12-13T13:05:00.000Z", "Dec 12, 8:20 AM"],
  ])("shows when the draft expires in office time: %s", (_label, expires_at, now, shown) => {
    expect(readyCard({ expires_at }, { now }).text("expires")).toBe(shown);
  });

  it("adds the zone on a device in another zone at that moment, and not in one that keeps the same time", () => {
    expect(readyCard({}, { zone: "America/Chicago" }).text("expires")).toBe("8:20 AM EST");
    expect(readyCard({ expires_at: "2026-07-01T12:20:00.000Z" }, { zone: "America/Los_Angeles", now: "2026-07-01T12:05:00.000Z" }).text("expires")).toBe("8:20 AM EDT");
    expect(readyCard({}, { zone: "America/Los_Angeles", now: "2026-12-13T13:05:00.000Z" }).text("expires")).toBe("Dec 12, 8:20 AM EST");
    expect(readyCard({}, { zone: "America/Toronto" }).text("expires")).toBe("8:20 AM");
  });

  it("shows the server's own text when expires_at is in another form, never an empty row or a guess", () => {
    for (const expires_at of ["soon", "2026-12-12 13:20", "12/12/2026 1:20 PM", "2026-99-99T13:20:00.000Z"]) {
      const card = readyCard({ expires_at });
      expect([card.text("expires"), card.visible("expires-row")]).toEqual(["2026-12-12 08:20 EST", true]);
    }
    expect(readyCard({ expires_at: "soon", expires_at_local: null }).text("expires")).toBe("soon");
  });

  // ---------- the note to the model ----------

  const note = (text: string) => `Podium message card, draft_id ${DRAFT_ID}: ${text}`;
  const SENT_NOTE = note("The user pressed Send and Podium accepted the message; delivery is not confirmed. Do not prepare it again.");
  const UNKNOWN_NOTE = note("It is not known whether the message was sent. Read the Podium conversation before anything else, and do not prepare the message again until then.");
  const REFUSED_NOTE = note("The user pressed Send, but this press sent nothing.");
  const CANCEL_NOTE = note("The user pressed Cancel; nothing was sent.");

  it.each([
    ["sent", (card: Card) => card.sendAnswer({ status: "sent_to_podium" }), SENT_NOTE],
    ["unconfirmed", (card: Card) => card.sendAnswer({ status: "unconfirmed", note: "PLANTED" }, true), UNKNOWN_NOTE],
    ["an answer the card does not know", (card: Card) => card.sendAnswer({ status: "PLANTED" }), UNKNOWN_NOTE],
    ["the app's error", (card: Card) => card.answer(SEND_TOOL, { error: { code: -32000, message: "PLANTED" } }), UNKNOWN_NOTE],
    ["no answer yet", (card: Card) => card.wait(60), UNKNOWN_NOTE],
    ["a repeat", (card: Card) => card.sendAnswer({ status: "blocked_already_sent", next_step: "PLANTED" }), note("The user pressed Send, but this press sent nothing: the same message was already sent or attempted in the last 15 minutes.")],
    ["not sent", (card: Card) => card.sendAnswer({ status: "not_sent", note: "PLANTED" }, true), REFUSED_NOTE],
    ["opted out", (card: Card) => card.sendAnswer({ status: "not_sent_opted_out", next_step: "PLANTED" }), note("The user pressed Send, but this press sent nothing: the customer opted out of messages.")],
  ])("tells the model the outcome of a press: %s", (_label, answer, expected) => {
    const card = readyCard();
    expect(card.notes()).toEqual([]);
    card.press("send");
    answer(card);
    expect(card.notes()).toEqual([expected]);
    const message = card.sent.find((sent) => sent.method === "ui/update-model-context");
    expect(McpUiUpdateModelContextRequestSchema.safeParse(message).success).toBe(true);
    expect(message!.id).toBeDefined();
  });

  it("tells the model about Cancel, and what the server says when the card opens, except that it waits", () => {
    const cancelled = readyCard();
    cancelled.press("cancel");
    expect(cancelled.notes()).toEqual([CANCEL_NOTE]);
    for (const [state, expected] of [
      ["sent", SENT_NOTE], ["cancelled", CANCEL_NOTE], ["expired", note("The draft expired; nothing was sent.")],
      ["rejected", REFUSED_NOTE], ["unknown", UNKNOWN_NOTE], ["sending", UNKNOWN_NOTE],
    ] as const) {
      const card = drawnCard();
      card.state(state);
      expect(card.notes(), state).toEqual([expected]);
    }
    const waiting = readyCard();
    waiting.show("visible");
    waiting.state("waiting");
    expect(waiting.notes()).toEqual([]);
  });

  it("replaces the note with a later outcome, and stays at not known after a lost press until the server settles it", () => {
    const late = readyCard();
    late.press("send");
    late.wait(60);
    late.sendAnswer({ status: "sent_to_podium" });
    expect(late.notes()).toEqual([UNKNOWN_NOTE, SENT_NOTE]);
    // The only press was slow, not lost: its own refusal is the outcome.
    const refused = readyCard();
    refused.press("send");
    refused.wait(60);
    refused.sendAnswer({ status: "not_sent" }, true);
    expect(refused.notes()).toEqual([UNKNOWN_NOTE, REFUSED_NOTE]);

    const lost = readyCard();
    lost.press("send");
    lost.answer(SEND_TOOL, { error: { code: -32001, message: "PLANTED" } });
    lost.state("waiting");
    lost.press("send");
    lost.sendAnswer({ status: "not_sent" }, true);
    lost.state("waiting");
    lost.press("cancel");
    expect(lost.notes()).toEqual([UNKNOWN_NOTE]);
    lost.answer(CANCEL_TOOL, { result: { structuredContent: { state: "cancelled", at: NOW } } });
    expect(lost.notes()).toEqual([UNKNOWN_NOTE, CANCEL_NOTE]);

    // The state never came, so this page cannot say that nothing was sent before.
    const unread = drawnCard();
    unread.wait(5);
    unread.press("cancel");
    expect(unread.says()[1]).toMatch(/Check the conversation/);
    expect(unread.notes()).toEqual([UNKNOWN_NOTE]);
  });

  it("puts no recipient, message text or planted text in a note", () => {
    for (const status of ["sent_to_podium", "unconfirmed", "not_sent", "blocked_already_sent", "not_sent_opted_out", "PLANTED"]) {
      const card = readyCard({ warnings: ["PLANTED"] });
      card.press("send");
      card.sendAnswer({ status, note: "PLANTED", next_step: "PLANTED" });
      for (const text of card.notes()) expect(text).not.toMatch(/PLANTED|Ana|5550100|Thursday|podium_/);
    }
  });

  it("is the same card in an app without notes, one that refuses them and one that never answers them", () => {
    const run = (notes: boolean, refuse: boolean) => {
      const card = readyCard({}, { notes });
      card.press("send");
      card.sendAnswer({ status: "sent_to_podium", at: NOW });
      if (refuse) card.deliver({ jsonrpc: "2.0", id: card.sent.find((sent) => sent.method === "ui/update-model-context")!.id, error: { code: -32000, message: "Context update denied" } });
      card.wait(600);
      return { screen: [...card.says(), card.visible("actions"), card.sends().length], notes: card.notes().length };
    };
    const silent = run(true, false);
    expect(run(false, false)).toEqual({ ...silent, notes: 0 });
    expect(run(true, true)).toEqual(silent);
    expect(silent.notes).toBe(1);
  });

  // ---------- the app around the card ----------

  it("keeps the draft on screen when another result arrives: what is pressed is what was read", () => {
    const card = readyCard();
    card.deliver(result({ text: "Other text", draft_id: `pd_${"b".repeat(22)}` }));
    expect(card.text("text")).toBe(PREVIEW.text);
    card.press("send");
    expect(card.sends()[0]!.params.arguments).toEqual({ draft_id: DRAFT_ID });
  });

  it("ignores other windows, answers the host's requests and reports a changed height once", () => {
    const card = openCard();
    card.deliver(result(), {});
    expect(card.visible("draft")).toBe(false);
    const ready = readyCard();
    ready.deliver({ jsonrpc: "2.0", id: 77, method: "ui/resource-teardown", params: {} });
    expect(ready.sent.at(-1)).toEqual({ jsonrpc: "2.0", id: 77, result: {} });
    ready.deliver({ jsonrpc: "2.0", id: 78, method: "unknown/method" });
    expect(ready.sent.at(-1)).toMatchObject({ id: 78, error: { code: -32601 } });
    const heights = () => ready.sent.filter((message) => message.method === "ui/notifications/size-changed").map((message) => message.params.height);
    expect(ready.observed.map((item) => item.element)).toEqual([ready.root]);
    const before = heights().length;
    ready.observed[0]!.notify();
    expect(heights()).toHaveLength(before);
    ready.root.height = 180.2;
    ready.observed[0]!.notify();
    expect(heights().slice(before)).toEqual([181]);
  });

  it("recovers when the app finishes opening the card late, before or after the draft arrives, and then sends the note", () => {
    const card = openCard();
    card.wait(60);
    expect(card.text("detail")).toMatch(/not finished opening/);
    card.deliver({ jsonrpc: "2.0", id: card.sent[0]!.id, result: {} });
    card.deliver(result());
    card.state("waiting");
    expect([card.visible("actions"), card.visible("detail")]).toEqual([true, false]);

    const early = openCard();
    early.wait(60);
    early.deliver(result());
    early.state("sent", NOW);
    expect(early.says()).toEqual(["Text sent", "Sent at 8:05 AM."]);
    expect(early.notes()).toEqual([]);
    early.deliver({ jsonrpc: "2.0", id: early.sent[0]!.id, result: { hostCapabilities: { updateModelContext: {} } } });
    expect(early.notes()).toEqual([SENT_NOTE]);
    expect(early.says()).toEqual(["Text sent", "Sent at 8:05 AM."]);
  });
});
