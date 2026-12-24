import { OFFICE_TIME_ZONE } from "../business/profile.js";

/**
 * The confirm card of podium_preview_message: one
 * self-contained HTML string, with no build step and no external origin. It
 * speaks the MCP Apps messages (spec 2026-01-26, and ui/update-model-context as
 * @modelcontextprotocol/ext-apps 2.0.4 types it) over postMessage directly,
 * because the SDK's browser bundle is about 540 KB and this card needs few
 * messages. tests/send-card.test.ts runs the script against an invented host
 * and checks its messages with the SDK's schemas.
 *
 * Rules it keeps:
 * - Record text and the message are set with textContent, never as HTML.
 * - Every other word on it is its own fixed sentence, chosen by state: never a
 *   text written for the model, an error text or a provider's text.
 * - Only a press of Send calls podium_send_approved_message, with the draft_id
 *   of the draft on screen and nothing else. What is sent is the draft stored
 *   on the server, whatever the card shows or says.
 * - The server decides where a draft stands. The app may draw a used card
 *   again from its saved result, so the card asks (podium_message_draft_status)
 *   before it offers the buttons, when it becomes visible and when the draft
 *   expires. The device's clock only decides when to ask.
 * - The server sends a draft once at most, so offering the buttons when the
 *   state cannot be read is safe.
 * - The note to the model (ui/update-model-context) is one fixed text per
 *   outcome plus the draft_id. It is information, never approval, and best
 *   effort: whatever the app does with it, the card stays the same.
 */
export const SEND_CARD_HTML = String.raw`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Podium message</title>
<style>
:root { color-scheme: light dark; }
:root[data-theme="light"] { color-scheme: light; }
:root[data-theme="dark"] { color-scheme: dark; }
* { box-sizing: border-box; }
[hidden] { display: none !important; }
html, body { margin: 0; background: transparent; }
main { padding: 16px; font: 14px/1.5 var(--font-sans, system-ui, sans-serif); color: var(--color-text-primary, light-dark(#1a1a1a, #f2f2f2)); }
h1 { margin: 0 0 12px; font-size: 16px; font-weight: 600; line-height: 1.3; }
dl { margin: 0 0 12px; }
dl div { display: grid; grid-template-columns: 88px 1fr; gap: 12px; margin: 0 0 4px; }
dt { color: var(--color-text-secondary, light-dark(#595959, #b8b8b8)); }
dd { margin: 0; overflow-wrap: anywhere; }
#text { margin: 0 0 12px; padding: 12px; white-space: pre-wrap; overflow-wrap: anywhere; border-radius: var(--border-radius-md, 8px); background: var(--color-background-secondary, light-dark(#f2f2f2, #2b2b2b)); }
#warning { margin: 0 0 12px; padding-left: 12px; white-space: pre-line; border-left: 3px solid var(--color-border-warning, light-dark(#a35200, #f0a040)); }
#skeleton i { display: block; height: 14px; margin: 0 0 10px; border-radius: 4px; background: var(--color-background-secondary, light-dark(#e6e6e6, #333)); }
#actions { display: flex; flex-wrap: wrap; gap: 8px; }
button { min-height: 44px; padding: 0 20px; font: inherit; font-weight: 600; border-radius: var(--border-radius-md, 8px); border: 1px solid var(--color-border-primary, light-dark(#8c8c8c, #8c8c8c)); background: transparent; color: inherit; cursor: pointer; }
button:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
button:disabled { opacity: 0.5; cursor: default; }
#send { border-color: transparent; background: var(--color-text-primary, light-dark(#1a1a1a, #f2f2f2)); color: var(--color-background-primary, light-dark(#ffffff, #1a1a1a)); }
#detail { margin: 0; overflow-wrap: anywhere; }
#actions + div > #detail { margin-top: 12px; }
</style>
</head>
<body>
<main>
<h1 id="title" aria-live="polite">Preparing the message</h1>
<div id="skeleton" aria-hidden="true"><i style="width:60%"></i><i></i><i style="width:80%"></i></div>
<div id="draft" hidden>
<dl>
<div><dt>To</dt><dd id="to"></dd></div>
<div id="subject-row" hidden><dt>Subject</dt><dd id="subject"></dd></div>
<div id="sender-row" hidden><dt>Sent as</dt><dd id="sender"></dd></div>
<div id="contact-row" hidden><dt>Saves as</dt><dd id="contact"></dd></div>
<div id="inbox-row" hidden><dt>Inbox</dt><dd id="inbox"></dd></div>
<div id="expires-row" hidden><dt>Expires</dt><dd id="expires"></dd></div>
</dl>
<p id="text"></p>
<p id="warning" hidden></p>
</div>
<div id="actions" hidden>
<button id="send" type="button">Send</button>
<button id="cancel" type="button">Cancel</button>
</div>
<div role="status">
<p id="detail" hidden></p>
</div>
</main>
<script>
(function () {
  "use strict";
  var SLOW_ANSWER_MS = 60000;
  var STATE_WAIT_MS = 5000;
  /** The server stops saying "sending" after a minute, so one more question then settles it. */
  var SENDING_RECHECK_MS = 61000;
  var OFFICE = ${JSON.stringify(OFFICE_TIME_ZONE)};
  var host = window.parent;
  var root = document.documentElement;
  var draftId = null;
  var email = false;
  var expiresAt = null;
  /** A press without its answer yet. */
  var pending = false;
  /** A press whose answer the app lost: the message may have gone out. */
  var lost = false;
  /** A press the server refused, sending nothing. */
  var refused = false;
  /** The server said on this page that the draft was still unused. */
  var verified = false;
  var cancelled = false;
  /** The card has its last word. */
  var finished = false;
  /** Counts the presses: what the server said before one no longer offers or takes away its buttons. */
  var presses = 0;
  var asked = 0;
  var applied = 0;
  var canNote = false;
  var lastNote = null;
  var nextId = 1;
  var waiting = {};
  var ready = false;
  var sentHeight = null;

  var UNKNOWN = "We can't tell if this was sent";
  var CHECK = "Check the conversation in Podium before you send it again.";
  var AGAIN = "We can't tell if the first try went out. Check the conversation in Podium before pressing Send again.";
  var ASK_NEW = "Ask for a new one in the chat.";
  var NOTHING = "Nothing was sent.";
  var SENT_BEFORE = "Check the conversation in Podium to see if it was sent before.";
  var UNKNOWN_NOTE = "It is not known whether the message was sent. Read the Podium conversation before anything else, and do not prepare the message again until then.";
  var NOTES = {
    sent: "The user pressed Send and Podium accepted the message; delivery is not confirmed. Do not prepare it again.",
    unknown: UNKNOWN_NOTE,
    repeat: "The user pressed Send, but this press sent nothing: the same message was already sent or attempted in the last 15 minutes.",
    refused: "The user pressed Send, but this press sent nothing.",
    optedOut: "The user pressed Send, but this press sent nothing: the customer opted out of messages.",
    cancelled: "The user pressed Cancel; nothing was sent.",
    expired: "The draft expired; nothing was sent."
  };

  function element(id) { return document.getElementById(id); }
  function show(id, text) {
    element(id).textContent = text ? String(text) : "";
    element(id).hidden = !text;
  }
  function row(id, text) {
    show(id, text);
    element(id + "-row").hidden = !text;
  }
  function say(title, detail) {
    show("title", title);
    show("detail", detail);
    reportSize();
  }
  function has(object, key) { return Object.prototype.hasOwnProperty.call(object, key); }

  function format(ms, options, zone) {
    var all = { timeZone: zone };
    Object.keys(options).forEach(function (key) { all[key] = options[key]; });
    return new Intl.DateTimeFormat("en-US", all).format(ms).replace(/\u202f/g, " ");
  }
  /** A server time as "8:20 AM" in office time; with the date when it is not today, and the zone when this device is in another. "" when it cannot be read. */
  function when(value) {
    var iso = String(value).replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d) E([SD])T$/, function (all, day, time, zone) {
      return day + "T" + time + ":00-0" + (zone === "S" ? 5 : 4) + ":00";
    });
    var ms = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|-0[45]:00)$/.test(iso) ? Date.parse(iso) : NaN;
    if (isNaN(ms)) return "";
    try {
      var day = { year: "numeric", month: "numeric", day: "numeric" };
      var full = { year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" };
      var options = { hour: "numeric", minute: "2-digit" };
      if (format(ms, day, OFFICE) !== format(Date.now(), day, OFFICE)) {
        options.month = "short";
        options.day = "numeric";
      }
      if (format(ms, full) !== format(ms, full, OFFICE)) options.timeZoneName = "short";
      return format(ms, options, OFFICE);
    } catch (error) {
      return "";
    }
  }

  /** Nothing to press any more: a closed card is not a question. */
  function close(title, detail) {
    element("actions").hidden = true;
    element("expires-row").hidden = true;
    say(title, detail);
  }
  function offer(detail) {
    element("send").disabled = false;
    element("cancel").disabled = false;
    element("actions").hidden = false;
    element("expires-row").hidden = !element("expires").textContent;
    say(email ? "Send this email?" : "Send this text message?", detail);
  }
  function notReady() {
    finished = true;
    element("skeleton").hidden = true;
    close("Message not ready", NOTHING + " The chat explains what is missing.");
  }
  /** A card that cannot ask about its draft, which may have been sent. */
  function unusable() {
    element("skeleton").hidden = true;
    close("This card can't be used anymore", "Check the conversation in Podium to see if it was sent.");
  }

  /** Tells the model the outcome, when the app takes such notes. Its answer is not read. */
  function note(kind) {
    if (kind === lastNote) return;
    lastNote = kind;
    sendNote();
  }
  function sendNote() {
    if (!canNote || lastNote === null) return;
    post({ id: nextId++, method: "ui/update-model-context", params: { content: [{ type: "text", text: "Podium message card, draft_id " + draftId + ": " + NOTES[lastNote] }] } });
  }

  function post(message) {
    message.jsonrpc = "2.0";
    host.postMessage(message, "*");
  }
  function reportSize() {
    if (!ready) return;
    var height = Math.ceil(root.getBoundingClientRect().height);
    if (height === sentHeight) return;
    sentHeight = height;
    post({ method: "ui/notifications/size-changed", params: { height: height } });
  }
  function request(method, params, done) {
    var id = nextId++;
    // A slow answer is announced, not dropped: the app may be showing an approval prompt.
    var timer = setTimeout(function () { done({ slow: true }); }, SLOW_ANSWER_MS);
    waiting[id] = function (answer) {
      delete waiting[id];
      clearTimeout(timer);
      done(answer);
    };
    post({ id: id, method: method, params: params });
  }

  function applyContext(context) {
    if (!context) return;
    if (context.theme === "light" || context.theme === "dark") root.setAttribute("data-theme", context.theme);
    var variables = (context.styles && context.styles.variables) || {};
    Object.keys(variables).forEach(function (name) {
      if (name.slice(0, 2) === "--" && typeof variables[name] === "string") root.style.setProperty(name, variables[name]);
    });
    var insets = context.safeAreaInsets;
    if (insets) {
      ["top", "right", "bottom", "left"].forEach(function (side) {
        if (typeof insets[side] === "number") root.style.setProperty("padding-" + side, insets[side] + "px");
      });
    }
  }
  function readable(address) {
    return String(address).replace(/^\+1(\d{3})(\d{3})(\d{4})$/, "($1) $2-$3");
  }

  function onToolResult(result) {
    if (finished || draftId !== null) return;
    if (result && result.isError) return notReady();
    var data = result && result.structuredContent;
    if (!data || !data.recipient || typeof data.text !== "string") return unusable();
    email = data.channel === "email";
    element("skeleton").hidden = true;
    var address = readable(data.recipient.address);
    show("to", data.recipient.name ? data.recipient.name + ", " + address : address);
    row("subject", data.subject);
    row("sender", data.sender_name);
    row("contact", data.contact_name === data.recipient.name ? null : data.contact_name);
    row("inbox", data.open_in_inbox ? "Stays open in Podium" : null);
    show("text", data.text);
    var warnings = [];
    if (data.recipient.source === "new_recipient") warnings.push("New recipient, not checked against our records. Make sure the " + (email ? "address" : "number") + " is right.");
    if (data.opt_out === "not_checked") warnings.push("We couldn't check if this customer asked not to get messages. It is checked again before sending.");
    show("warning", warnings.join("\n"));
    element("draft").hidden = false;
    if (typeof data.draft_id !== "string") {
      finished = true;
      return close("Not sent", data.opt_out === "opted_out" ? OPTED_OUT : ASK_NEW);
    }
    // No expiry time: the card cannot tell whether this draft still waits.
    if (typeof data.expires_at !== "string") {
      finished = true;
      return unusable();
    }
    draftId = data.draft_id;
    expiresAt = data.expires_at;
    show("expires", when(expiresAt) || data.expires_at_local || expiresAt);
    element("send").textContent = email ? "Send email" : "Send text";
    say(email ? "Email" : "Text message", "");
    ask(function () { offer(""); });
    var left = Date.parse(expiresAt) - Date.now();
    if (left > 0) setTimeout(function () { ask(); }, left + 1000);
  }

  var OPTED_OUT = "This customer asked not to get messages from us.";
  /** States that never change again. */
  var FINAL = {
    sent: function (at) {
      note("sent");
      close(email ? "Email sent" : "Text sent", when(at) ? "Sent at " + when(at) + "." : "");
    },
    rejected: function () {
      note("refused");
      close("Not sent", "Podium did not accept the message. " + ASK_NEW);
    },
    cancelled: function () {
      note("cancelled");
      close("Cancelled", NOTHING);
    },
    expired: function (at) {
      if (cancelled) return FINAL.cancelled();
      note("expired");
      var time = when(at) || when(expiresAt);
      close("Not sent", "This message expired" + (time ? " at " + time : "") + ". " + ASK_NEW);
    }
  };
  function finish(state, at) {
    finished = true;
    FINAL[state](at);
  }
  function stateOf(answer) {
    var result = answer.result;
    var data = result && !result.isError && result.structuredContent;
    return data && (has(FINAL, data.state) || data.state === "waiting" || data.state === "sending" || data.state === "unknown") ? data : null;
  }
  /** Shows where the server says the draft stands. An answer from before the last press, or with a press on its way, counts only when it is final. */
  function showState(data, since) {
    if (finished) return;
    if (data.state === "cancelled" && data.history_recorded === false) {
      finished = true;
      note("cancelled");
      return close("Cancelled", "Nothing was sent. Cancellation history is unconfirmed. Check the conversation in Podium before drafting again.");
    }
    if (has(FINAL, data.state)) return finish(data.state, data.at);
    if (pending || since !== presses) return;
    if (data.state === "waiting") {
      if (cancelled) {
        if (lost) return;
        note("cancelled");
        return close("Cancelled", NOTHING);
      }
      verified = true;
      return offer(lost ? AGAIN : refused ? "Not sent. Try again in a moment." : "");
    }
    note("unknown");
    if (data.state === "unknown") return close(UNKNOWN, CHECK);
    close("Sending...", "");
    setTimeout(function () { ask(function () { close(UNKNOWN, CHECK); }); }, SENDING_RECHECK_MS);
  }
  /** Asks the server where the draft stands. Without an answer in time, or with a failed one, "instead" runs; a later answer still counts. */
  function ask(instead) {
    if (finished || draftId === null) return;
    var turn = ++asked;
    var since = presses;
    function giveUp() {
      var run = instead;
      instead = null;
      if (run && !finished && !pending && since === presses && applied < turn) run();
    }
    setTimeout(giveUp, STATE_WAIT_MS);
    request("tools/call", { name: "podium_message_draft_status", arguments: { draft_id: draftId } }, function (answer) {
      if (answer.slow) return;
      var data = stateOf(answer);
      if (!data) return giveUp();
      if (turn < applied && !has(FINAL, data.state)) return;
      applied = Math.max(applied, turn);
      showState(data, since);
    });
  }

  function onSendAnswer(answer) {
    if (finished) return;
    if (answer.slow) {
      note("unknown");
      say("No answer yet", "If the app is asking for approval, answer it there. If not: " + CHECK);
      return ask();
    }
    pending = false;
    var result = answer.result || {};
    var data = result.structuredContent || {};
    if (data.status === "sent_to_podium" && !result.isError) return finish("sent", data.at);
    if (data.status === "blocked_already_sent") {
      finished = true;
      note("repeat");
      var earlier = when((data.earlier_send || {}).started_at);
      var until = when(data.blocked_until);
      return close("Not sent", "The same message was already sent or tried" + (earlier ? " at " + earlier : " a few minutes ago") + ". Check the conversation in Podium before another attempt." + (until ? " The repeat block lasts until " + until + "." : ""));
    }
    if (data.status === "not_sent_opted_out") {
      finished = true;
      note("optedOut");
      return close("Not sent", OPTED_OUT);
    }
    if (data.status === "not_sent" && !lost) {
      refused = true;
      note("refused");
      close("Not sent", "");
      return ask(function () { close("Not sent", "Check the conversation in Podium before you ask for a new one."); });
    }
    // A refusal is about its own press only: an earlier one may have used the draft.
    lost = true;
    note("unknown");
    close(UNKNOWN, CHECK);
    // A call the app itself refused or lost can be pressed again even when the state cannot be read.
    ask(answer.error ? function () { offer(AGAIN); } : undefined);
  }

  element("send").addEventListener("click", function () {
    if (draftId === null || finished || pending || cancelled) return;
    pending = true;
    presses += 1;
    element("send").disabled = true;
    element("cancel").disabled = true;
    say("Sending...", "");
    request("tools/call", { name: "podium_send_approved_message", arguments: { draft_id: draftId } }, onSendAnswer);
  });
  element("cancel").addEventListener("click", function () {
    if (draftId === null || finished || pending || cancelled) return;
    cancelled = true;
    presses += 1;
    var since = presses;
    var sure = verified && !lost;
    note(sure ? "cancelled" : "unknown");
    close("Cancelled", sure ? NOTHING : SENT_BEFORE);
    request("tools/call", { name: "podium_cancel_message_draft", arguments: { draft_id: draftId } }, function (answer) {
      var data = answer.slow ? null : stateOf(answer);
      if (data) return showState(data, since);
      if (finished) return;
      // Not confirmed: the draft may have been sent from another device since this card last asked.
      note("unknown");
      close("Cancelled", SENT_BEFORE);
      ask();
    });
  });
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") ask();
  });

  window.addEventListener("message", function (event) {
    var message = event.data;
    if (event.source !== host || !message || message.jsonrpc !== "2.0") return;
    if (!message.method) {
      if (waiting[message.id]) waiting[message.id](message);
      return;
    }
    if (message.id !== undefined) {
      if (message.method === "ui/resource-teardown" || message.method === "ping") post({ id: message.id, result: {} });
      else post({ id: message.id, error: { code: -32601, message: "Method not found" } });
      return;
    }
    if (message.method === "ui/notifications/tool-result") onToolResult(message.params);
    if (message.method === "ui/notifications/tool-cancelled" && draftId === null && !finished) notReady();
    if (message.method === "ui/notifications/host-context-changed") applyContext(message.params);
  });

  request("ui/initialize", {
    appInfo: { name: "roofing-ops-podium-send-card", version: "0.1.0" },
    appCapabilities: {},
    protocolVersion: "2026-01-26"
  }, function (answer) {
    if (answer.slow || answer.error) {
      if (draftId !== null || finished) return;
      if (answer.slow) return show("detail", "The app has not finished opening this card yet.");
      return unusable();
    }
    if (draftId === null && !finished) show("detail", "");
    var capabilities = (answer.result || {}).hostCapabilities;
    canNote = Boolean(capabilities && capabilities.updateModelContext);
    applyContext((answer.result || {}).hostContext);
    post({ method: "ui/notifications/initialized", params: {} });
    ready = true;
    sendNote();
    if (typeof ResizeObserver === "function") new ResizeObserver(reportSize).observe(root);
    reportSize();
  });
})();
</script>
</body>
</html>
`;
