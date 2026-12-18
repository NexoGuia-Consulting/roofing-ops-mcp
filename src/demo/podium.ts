import type { DemoHandler } from "./fetch.js";
import type { Row } from "./state.js";

/**
 * The demo's Podium: the /v4 endpoints this server's Podium client calls,
 * answered from memory with the shapes of the real API: every answer is
 * { data, metadata }, lists carry metadata.nextCursor, and the messages
 * endpoint refuses `limit`. A path the client does not call is a 404, a
 * method it does not use a 405, a parameter or body outside what it sends a
 * 400, and any token other than the demo's own a 401. A message "sent" here
 * is added to its conversation in memory and goes nowhere.
 */

/** The demo's Podium token. Not a secret: it only opens the in-memory account. */
export const DEMO_PODIUM_TOKEN = "demo-podium-token";

/** The starting data of the demo's Podium account, as Podium returns each record. */
export interface PodiumDataset {
  locations: Row[];
  users: Row[];
  /** Without `conversations`: they are found by channel when a contact is read. */
  contacts: Row[];
  conversations: Row[];
  /** The messages of each conversation, by conversation uid. */
  messages: Record<string, Row[]>;
  calls: Row[];
  /** The voicemail of each call that has one, by call uid. */
  voicemails: Record<string, Row>;
}

/** The first digit of a uid says what it names. */
const UID_KINDS = { location: "1", user: "2", contact: "3", conversation: "4", message: "5", call: "6", voicemail: "7", note: "8", appointment: "9" } as const;
export type UidKind = keyof typeof UID_KINDS;

/** A fixed, valid uid (UUID form) for record `n` of a kind. */
export function podiumUid(kind: UidKind, n: number): string {
  return `${UID_KINDS[kind]}0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

export interface PodiumState {
  readonly locations: Map<string, Row>;
  readonly users: Map<string, Row>;
  readonly contacts: Map<string, Row>;
  readonly conversations: Map<string, Row>;
  readonly messages: Map<string, Row[]>;
  readonly calls: Map<string, Row>;
  readonly voicemails: Map<string, Row>;
  /** Internal notes written during the session. */
  readonly notes: Map<string, Row>;
  readonly appointments: Map<string, Row>;
  /** The time of a write, ISO UTC. */
  nowIso(): string;
  newUid(kind: "contact" | "conversation" | "message" | "note" | "appointment"): string;
}

/** The account in memory, copied from the dataset: a restart gives the starting data back. */
export function createPodiumState(dataset: PodiumDataset, now: () => number = Date.now): PodiumState {
  const table = (rows: Row[]) => new Map(structuredClone(rows).map((row) => [row.uid as string, row]));
  const entries = <T>(record: Record<string, T>) => new Map(Object.entries(structuredClone(record)));
  const counters = {
    contact: dataset.contacts.length,
    conversation: dataset.conversations.length,
    message: Object.values(dataset.messages).reduce((total, rows) => total + rows.length, 0),
    note: 0,
    appointment: 0,
  };
  return {
    locations: table(dataset.locations),
    users: table(dataset.users),
    contacts: table(dataset.contacts),
    conversations: table(dataset.conversations),
    messages: entries(dataset.messages),
    calls: table(dataset.calls),
    voicemails: entries(dataset.voicemails),
    notes: new Map(),
    appointments: new Map(),
    nowIso: () => new Date(now()).toISOString(),
    newUid(kind) {
      counters[kind] += 1;
      return podiumUid(kind, counters[kind]);
    },
  };
}

// ---- Answers and errors ----

class PodiumHttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}
const badRequest = (message: string) => new PodiumHttpError(400, "invalid_request_values", message);
const badCursor = () => new PodiumHttpError(400, "invalid_cursor", "The cursor is not valid for this list.");
const notFound = (what: string) => new PodiumHttpError(404, "resource_not_found", `${what} not found.`);
const noRoute = () => new PodiumHttpError(404, "route_not_found", "Not supported by the demo backend.");
const badMethod = () => new PodiumHttpError(405, "bad_request", "Method not allowed.");

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const single = (data: unknown, status = 200) => json(status, { data, metadata: {} });

const isRow = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): string | null => (typeof value === "string" && value.trim() !== "" ? value : null);

// ---- Lists ----

const DEFAULT_PAGE = 10;
const MAX_PAGE = 100;
/** Podium's fixed page of messages. */
const MESSAGES_PAGE = 50;

/** What a cursor carries: the list it belongs to, the filters of its first page and where the next page starts. */
interface CursorState {
  v: 1;
  list: string;
  filters: Record<string, string>;
  offset: number;
}

function encodeCursor(state: CursorState): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(JSON.stringify(state))) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeCursor(raw: string, list: string): CursorState {
  let value: unknown;
  try {
    const binary = atob(raw.replace(/-/g, "+").replace(/_/g, "/"));
    value = JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0))));
  } catch {
    throw badCursor();
  }
  if (!isRow(value) || value.v !== 1 || value.list !== list || !Number.isSafeInteger(value.offset) || (value.offset as number) < 0
    || !isRow(value.filters) || !Object.values(value.filters).every((entry) => typeof entry === "string")) throw badCursor();
  return value as unknown as CursorState;
}

interface ListSpec {
  /** The cursor's list name. */
  name: string;
  filters: readonly string[];
  /** The matching rows, in order. */
  rows: (filters: Record<string, string>) => Row[];
  /** A fixed page size: the list then refuses `limit`. */
  fixedPage?: number;
}

function listAnswer(url: URL, spec: ListSpec): Response {
  const query = url.searchParams;
  const cursor = query.get("cursor");
  // A cursor carries its filters, so the client sends nothing else with it but the page size.
  const allowed = cursor === null ? spec.filters : [];
  for (const name of query.keys()) {
    if (name === "cursor" || (name === "limit" && spec.fixedPage === undefined) || allowed.includes(name)) continue;
    throw badRequest(`Unsupported query parameter "${name}"${cursor === null ? "" : " with a cursor"}.`);
  }
  let size = spec.fixedPage ?? DEFAULT_PAGE;
  const limit = query.get("limit");
  if (limit !== null) {
    if (!/^\d{1,6}$/.test(limit)) throw badRequest("limit must be a whole number.");
    size = Math.min(Math.max(Number(limit), 1), MAX_PAGE);
  }
  const start: CursorState = cursor === null
    ? { v: 1, list: spec.name, filters: Object.fromEntries(spec.filters.flatMap((name) => (query.has(name) ? [[name, query.get(name)!]] : []))), offset: 0 }
    : decodeCursor(cursor, spec.name);
  const rows = spec.rows(start.filters);
  const end = start.offset + size;
  const nextCursor = end < rows.length ? encodeCursor({ ...start, offset: end }) : null;
  return json(200, { data: rows.slice(start.offset, end), metadata: { nextCursor } });
}

const timeOf = (row: Row, field: string) => Date.parse(String(row[field]));

/** Rows at or after `since` by `field`, oldest first unless order=desc; equal times keep the uid order. */
function byTime(rows: Row[], field: string, since: string | undefined, order: string | undefined): Row[] {
  if (order !== undefined && order !== "asc" && order !== "desc") throw badRequest("order must be asc or desc.");
  const from = since === undefined ? -Infinity : Date.parse(since);
  if (Number.isNaN(from)) throw badRequest("The date filter must be an ISO 8601 date-time.");
  const sorted = rows.filter((row) => timeOf(row, field) >= from)
    .sort((a, b) => timeOf(a, field) - timeOf(b, field) || String(a.uid).localeCompare(String(b.uid)));
  return order === "desc" ? sorted.reverse() : sorted;
}

const atLocation = (rows: Row[], uid: string | undefined) =>
  (uid === undefined ? rows : rows.filter((row) => String(row.locationUid).toLowerCase() === uid.toLowerCase()));
const named = (value: unknown, search: string | undefined) =>
  search === undefined || String(value).toLowerCase().includes(search.trim().toLowerCase());

// ---- Contacts ----

const sameChannel = (channel: unknown, type: string, identifier: string) =>
  isRow(channel) && channel.type === type && String(channel.identifier).toLowerCase() === identifier.toLowerCase();
const channelsOf = (contact: Row) => (Array.isArray(contact.channels) ? contact.channels.filter(isRow) : []);

/** The conversations on any of a contact's channels, newest activity first. */
function conversationsOf(state: PodiumState, contact: Row): Row[] {
  const rows = [...state.conversations.values()].filter((conversation) =>
    isRow(conversation.channel) && channelsOf(contact).some((channel) =>
      sameChannel(channel, (conversation.channel as Row).type as string, String((conversation.channel as Row).identifier))));
  return byTime(rows, "lastItemAt", undefined, "desc");
}

const contactView = (state: PodiumState, contact: Row): Row =>
  ({ ...contact, conversations: conversationsOf(state, contact).map((row) => ({ uid: row.uid })) });

function contactByChannel(state: PodiumState, type: string, identifier: string): Row | undefined {
  return [...state.contacts.values()].find((contact) => channelsOf(contact).some((channel) => sameChannel(channel, type, identifier)));
}

/** A contact by phone, email, its uid or the uid of one of its conversations, as Podium finds it. */
function contactByIdentifier(state: PodiumState, identifier: string): Row {
  const channel = state.conversations.get(identifier.toLowerCase())?.channel;
  const found = isRow(channel)
    ? contactByChannel(state, channel.type as string, channel.identifier as string)
    : state.contacts.get(identifier.toLowerCase()) ?? contactByChannel(state, identifier.includes("@") ? "email" : "phone", identifier);
  if (!found) throw notFound("Contact");
  return found;
}

const E164 = /^\+[1-9]\d{6,14}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function newChannel(type: unknown, identifier: unknown): Row {
  if (type !== "phone" && type !== "email") throw badRequest("channel.type must be phone or email.");
  if (typeof identifier !== "string" || !(type === "phone" ? E164 : EMAIL).test(identifier)) {
    throw badRequest(type === "phone" ? "A phone number must be in E.164 format." : "The email address is not valid.");
  }
  return { type, identifier: identifier.toLowerCase(), label: null, marketingOptedInLocationUids: [], transactionalOptedOutAt: null };
}

/** An active location to send from or to file a contact under. */
function activeLocation(state: PodiumState, uid: unknown): Row {
  const location = typeof uid === "string" ? state.locations.get(uid.toLowerCase()) : undefined;
  if (!location || location.archived === true) throw badRequest("The location is unknown or archived.");
  return location;
}

const ADDRESS_FIELDS = ["addressLine1", "addressLine2", "city", "state", "postalCode", "country"] as const;

/** The contact with the fields of a create or update body over its own; a new phone or email goes ahead of the ones it has. */
function withContactFields(state: PodiumState, contact: Row, body: Row): Row {
  const next: Row = { ...contact, updatedAt: state.nowIso() };
  if (body.name !== undefined) {
    if (text(body.name) === null) throw badRequest("name must be text.");
    next.name = body.name;
  }
  for (const [field, type] of [["email", "email"], ["phoneNumber", "phone"]] as const) {
    if (body[field] === undefined) continue;
    const channel = newChannel(type, body[field]);
    const owner = contactByChannel(state, type, channel.identifier as string);
    if (owner && owner.uid !== contact.uid) throw badRequest(`Another contact has this ${type}.`);
    if (!owner) next.channels = [channel, ...channelsOf(next)];
  }
  if (body.address !== undefined) {
    if (!isRow(body.address)) throw badRequest("address must be an object.");
    const given = body.address;
    next.address = { ...(isRow(contact.address) ? contact.address : {}), ...Object.fromEntries(ADDRESS_FIELDS.flatMap((key) => (given[key] === undefined ? [] : [[key, given[key]]]))) };
  }
  if (body.locations !== undefined) {
    if (!Array.isArray(body.locations) || body.locations.length === 0) throw badRequest("locations must be a list of location uids.");
    next.locations = body.locations.map((uid) => ({ uid: activeLocation(state, uid).uid }));
  }
  return next;
}

const blankContact = (state: PodiumState): Row => {
  const at = state.nowIso();
  return { uid: state.newUid("contact"), name: null, channels: [], address: null, locations: [], tags: [], attributes: [], createdAt: at, updatedAt: at };
};

function createContact(state: PodiumState, body: Row): Response {
  if (body.phoneNumber === undefined && body.email === undefined) throw badRequest("A contact needs a phone number or an email.");
  if (body.locations === undefined) throw badRequest("A contact needs at least one location.");
  const existing = (typeof body.phoneNumber === "string" ? contactByChannel(state, "phone", body.phoneNumber) : undefined)
    ?? (typeof body.email === "string" ? contactByChannel(state, "email", body.email) : undefined);
  const saved = withContactFields(state, existing ?? blankContact(state), body);
  state.contacts.set(saved.uid as string, saved);
  return single({ uid: saved.uid }, 202);
}

// ---- Messages and notes ----

function sendMessage(state: PodiumState, body: Row): Response {
  const content = text(body.body);
  if (content === null) throw badRequest("body must be text.");
  const to = isRow(body.channel) ? body.channel : {};
  const channel = newChannel(to.type, to.identifier);
  const location = activeLocation(state, body.locationUid);
  const at = state.nowIso();

  let contact = contactByChannel(state, channel.type as string, channel.identifier as string);
  if (!contact) contact = { ...blankContact(state), channels: [channel], locations: [{ uid: location.uid }] };
  if (text(body.contactName) !== null) contact = { ...contact, name: body.contactName, updatedAt: at };
  state.contacts.set(contact.uid as string, contact);

  const existing = [...state.conversations.values()].find((row) =>
    row.locationUid === location.uid && sameChannel(row.channel, channel.type as string, channel.identifier as string));
  const conversation: Row = {
    ...(existing ?? {
      uid: state.newUid("conversation"), channel: { type: channel.type, identifier: channel.identifier },
      // Podium opens a new conversation closed unless the sender asks for it in the inbox.
      closed: true, assignedUserUid: null, assigneeUids: [], locationUid: location.uid, createdAt: at,
    }),
    contactName: contact.name, lastItemAt: at, updatedAt: at,
    ...(body.setOpenInbox === true ? { closed: false } : {}),
  };
  state.conversations.set(conversation.uid as string, conversation);

  const sender = [...state.users.values()].find((user) => `${user.firstName} ${user.lastName}` === body.senderName);
  const message: Row = {
    uid: state.newUid("message"), conversation: { uid: conversation.uid }, createdAt: at, contactName: contact.name, senderUid: sender?.uid ?? null,
    body: content, ...(text(body.subject) === null ? {} : { subject: body.subject }), failureReason: null,
    items: [{ type: "message", sourceType: "outbound", deliveryStatus: "delivered", createdAt: at }],
  };
  state.messages.set(conversation.uid as string, [...(state.messages.get(conversation.uid as string) ?? []), message]);
  return single(message);
}

function createNote(state: PodiumState, conversationUid: string, body: Row): Response {
  const content = text(body.body);
  if (content === null) throw badRequest("body must be text.");
  const note: Row = { uid: state.newUid("note"), conversationUid, body: content, senderName: text(body.senderName), createdAt: state.nowIso() };
  state.notes.set(note.uid as string, note);
  return single(note);
}

function createAppointment(state: PodiumState, body: Row): Response {
  activeLocation(state, body.locationUid);
  if (text(body.contactName) === null || typeof body.contactPhoneNumber !== "string" || !E164.test(body.contactPhoneNumber)) {
    throw badRequest("An appointment needs contactName and contactPhoneNumber (E.164).");
  }
  if (Number.isNaN(Date.parse(String(body.datetime)))) throw badRequest("datetime must be an ISO 8601 date-time.");
  const appointment: Row = { ...body, uid: state.newUid("appointment"), createdAt: state.nowIso() };
  state.appointments.set(appointment.uid as string, appointment);
  return single(appointment);
}

// ---- Router ----

function readBody(raw: string | undefined): Row {
  let value: unknown;
  try { value = JSON.parse(raw ?? ""); } catch { throw badRequest("The body must be JSON."); }
  if (!isRow(value)) throw badRequest("The body must be a JSON object.");
  return value;
}

function noQuery(url: URL): void {
  for (const name of url.searchParams.keys()) throw badRequest(`Unsupported query parameter "${name}".`);
}

function route(state: PodiumState, url: URL, method: string, body: string | undefined): Response {
  let segments: string[];
  try { segments = url.pathname.slice("/v4/".length).split("/").map(decodeURIComponent); } catch { throw noRoute(); }
  const [resource, id, part] = segments;
  if (segments.length > 3 || segments.some((segment) => segment === "")) throw noRoute();
  const only = (...methods: string[]) => { if (!methods.includes(method)) throw badMethod(); };

  if (id === undefined) {
    switch (resource) {
      case "locations":
        only("GET");
        return listAnswer(url, { name: "locations", filters: ["search"], rows: ({ search }) => [...state.locations.values()].filter((row) => named(row.name, search)) });
      case "users":
        only("GET");
        return listAnswer(url, {
          name: "users", filters: ["search", "includeAgents"],
          rows: ({ search, includeAgents }) => {
            if (includeAgents !== undefined && includeAgents !== "true" && includeAgents !== "false") throw badRequest("includeAgents must be true or false.");
            return [...state.users.values()].filter((row) => (includeAgents === "true" || row.isAgent !== true) && named(`${row.firstName} ${row.lastName}`, search));
          },
        });
      case "contacts":
        only("GET", "POST");
        if (method === "POST") { noQuery(url); return createContact(state, readBody(body)); }
        return listAnswer(url, {
          name: "contacts", filters: ["updated_at"],
          rows: (filters) => byTime([...state.contacts.values()], "updatedAt", filters.updated_at, "desc").map((row) => contactView(state, row)),
        });
      case "conversations":
        only("GET");
        return listAnswer(url, {
          name: "conversations", filters: ["locationUid", "since", "order"],
          rows: ({ locationUid, since, order }) => byTime(atLocation([...state.conversations.values()], locationUid), "lastItemAt", since, order),
        });
      case "calls":
        only("GET");
        return listAnswer(url, {
          name: "calls", filters: ["locationUid", "since", "order"],
          rows: ({ locationUid, since, order }) => byTime(atLocation([...state.calls.values()], locationUid), "updatedAt", since, order),
        });
      case "messages":
        only("POST");
        noQuery(url);
        return sendMessage(state, readBody(body));
      case "appointments":
        only("POST");
        noQuery(url);
        return createAppointment(state, readBody(body));
      default:
        throw noRoute();
    }
  }

  if (resource === "contacts" && part === undefined) {
    only("GET", "PATCH");
    noQuery(url);
    const contact = contactByIdentifier(state, id);
    if (method === "GET") return single(contactView(state, contact));
    const saved = withContactFields(state, contact, readBody(body));
    state.contacts.set(saved.uid as string, saved);
    return single({ uid: saved.uid }, 202);
  }
  if (resource === "conversations" && (part === undefined || part === "messages" || part === "notes")) {
    only(part === "notes" ? "POST" : "GET");
    const uid = id.toLowerCase();
    const conversation = state.conversations.get(uid);
    if (!conversation) throw notFound("Conversation");
    if (part === "messages") {
      return listAnswer(url, { name: `messages:${uid}`, filters: ["order"], fixedPage: MESSAGES_PAGE, rows: ({ order }) => byTime(state.messages.get(uid) ?? [], "createdAt", undefined, order) });
    }
    noQuery(url);
    return part === "notes" ? createNote(state, uid, readBody(body)) : single(conversation);
  }
  if (resource === "calls" && (part === undefined || part === "voicemail")) {
    only("GET");
    noQuery(url);
    const found = (part === undefined ? state.calls : state.voicemails).get(id.toLowerCase());
    if (!found) throw notFound(part === undefined ? "Call" : "Voicemail");
    return single(found);
  }
  throw noRoute();
}

/** The handler for createDemoFetch: https://api.podium.com/v4/... */
export function podiumHandler(state: PodiumState): DemoHandler {
  return async (url, init) => {
    try {
      if (init.headers.get("authorization") !== `Bearer ${DEMO_PODIUM_TOKEN}`) throw new PodiumHttpError(401, "unauthenticated", "Unauthenticated.");
      return route(state, url, init.method, init.body);
    } catch (error) {
      if (error instanceof PodiumHttpError) return json(error.status, { code: error.code, message: error.message });
      return json(500, { code: "internal_server_error", message: `Demo backend error: ${error instanceof Error ? error.message : String(error)}` });
    }
  };
}
