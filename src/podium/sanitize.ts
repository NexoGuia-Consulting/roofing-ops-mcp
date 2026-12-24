/**
 * Allow-listed, compact views of Podium records. Unknown fields are dropped,
 * long text is shortened, and temporary attachment URLs are never returned.
 * Message and voicemail text is customer-written: untrusted data.
 */

import { PodiumApiError } from "./errors.js";

type Json = Record<string, unknown>;

/** Envelope of one Podium API answer, as the client returns it. */
export interface PodiumEnvelope {
  httpStatus: number;
  data: unknown;
  metadata: Record<string, unknown>;
  /** Original metadata from the provider, before a non-record is replaced with {}. */
  rawMetadata?: unknown;
}

/** Characters a view keeps in a uid: letters, digits, `_` and `-`, at most 64. */
const USABLE_UID = /^[a-zA-Z0-9_-]{1,64}$/;

export function isUsableUid(value: unknown): value is string {
  return typeof value === "string" && USABLE_UID.test(value);
}

const isRecord = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * A list read is usable only as HTTP 200 with an array. A non-empty string
 * cursor means another page; missing, null or "" is the last page. Any other
 * cursor is malformed, so the read fails instead of looking complete.
 */
export function requireListData(envelope: PodiumEnvelope): unknown[] {
  if (envelope.httpStatus !== 200 || !Array.isArray(envelope.data)) {
    throw new PodiumApiError("Podium returned an invalid list response.");
  }
  listCursor(listMetadata(envelope));
  return envelope.data;
}

/** A list whose every row is a record with a usable uid. */
export function requireRows(envelope: PodiumEnvelope): Json[] {
  const data = requireListData(envelope);
  if (data.some((item) => !isRecord(item) || !isUsableUid(item.uid))) {
    throw new PodiumApiError("Podium returned an invalid list response.");
  }
  return data as Json[];
}

/**
 * List metadata must be a record. Missing or null is a last page with no cursor.
 * A string, number or array is a failed list read, never a complete page.
 */
export function listMetadata(envelope: PodiumEnvelope): Record<string, unknown> {
  const raw = envelope.rawMetadata !== undefined ? envelope.rawMetadata : envelope.metadata;
  if (raw === undefined || raw === null) return {};
  if (isRecord(raw)) return raw;
  throw new PodiumApiError("Podium returned an invalid list response.");
}

/** The next-page cursor of a list answer, or null on the last page. */
export function listCursor(metadata: Record<string, unknown>): string | null {
  const next = metadata.nextCursor;
  if (next === undefined || next === null || next === "") return null;
  if (typeof next === "string") return next;
  throw new PodiumApiError("Podium returned an invalid list response.");
}

/** A single-record read: HTTP 200, a record and a usable uid. */
export function requireRecord(envelope: PodiumEnvelope, message: string): Json {
  if (envelope.httpStatus !== 200 || !isRecord(envelope.data) || !isUsableUid(envelope.data.uid)) {
    throw new PodiumApiError(message);
  }
  return envelope.data;
}

const obj = (value: unknown): Json => (value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {});
const arr = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const str = (value: unknown, max = 512): string | null => (typeof value === "string" ? value.slice(0, max) : null);
const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const bool = (value: unknown): boolean | null => (typeof value === "boolean" ? value : null);

export const MESSAGE_BODY_MAX = 1_000;
export const VOICEMAIL_TRANSCRIPT_MAX = 2_000;

function shortText(value: unknown, max: number): { text: string | null; truncated: boolean } {
  if (typeof value !== "string") return { text: null, truncated: false };
  return value.length > max ? { text: value.slice(0, max), truncated: true } : { text: value, truncated: false };
}

function uids(value: unknown): string[] {
  return arr(value).map((item) => str(obj(item).uid, 64)).filter((uid): uid is string => uid !== null).slice(0, 50);
}

export function sanitizeLocation(raw: unknown) {
  const item = obj(raw);
  return {
    uid: str(item.uid, 64),
    name: str(item.name),
    display_name: str(item.displayName),
    address: str(item.address),
    phone_number: str(item.phoneNumber, 32),
    podium_phone_number: str(item.podiumPhoneNumber, 32),
    organization_uid: str(item.organizationUid, 64),
    archived: bool(item.archived),
  };
}

/** Employee view: no email or personal phone. */
export function sanitizeUser(raw: unknown) {
  const item = obj(raw);
  return {
    uid: str(item.uid, 64),
    first_name: str(item.firstName, 128),
    last_name: str(item.lastName, 128),
    role: str(item.role, 64),
    archived: bool(item.archived),
    location_uids: uids(item.locations),
  };
}

export function sanitizeContact(raw: unknown) {
  const item = obj(raw);
  const address = obj(item.address);
  const hasAddress = Object.keys(address).length > 0;
  return {
    uid: str(item.uid, 64),
    name: str(item.name),
    channels: arr(item.channels).slice(0, 20).map((entry) => {
      const channel = obj(entry);
      return {
        type: str(channel.type, 32),
        identifier: str(channel.identifier, 256),
        label: str(channel.label, 128),
        marketing_opted_in_location_uids: arr(channel.marketingOptedInLocationUids).filter((uid) => typeof uid === "string").slice(0, 50),
        transactional_opted_out_at: str(channel.transactionalOptedOutAt, 64),
      };
    }),
    address: hasAddress
      ? {
          line1: str(address.addressLine1),
          line2: str(address.addressLine2),
          city: str(address.city, 128),
          state: str(address.state, 64),
          postal_code: str(address.postalCode, 32),
          country: str(address.country, 64),
        }
      : null,
    location_uids: uids(item.locations),
    conversation_uids: arr(item.conversations).map((entry) => (typeof entry === "string" ? entry.slice(0, 64) : str(obj(entry).uid, 64))).filter((uid): uid is string => Boolean(uid)).slice(0, 20),
    tags: arr(item.tags).slice(0, 30).map((tag) => str(obj(tag).label ?? obj(tag).name ?? tag, 128)).filter(Boolean),
    attributes: arr(item.attributes).slice(0, 20).map((entry) => {
      const attribute = obj(entry);
      return { label: str(attribute.label, 128), value: str(attribute.value) ?? num(attribute.value) ?? bool(attribute.value) };
    }),
    created_at: str(item.createdAt, 64),
    updated_at: str(item.updatedAt, 64),
  };
}

export function sanitizeConversation(raw: unknown) {
  const item = obj(raw);
  const channel = obj(item.channel);
  return {
    uid: str(item.uid, 64),
    contact_name: str(item.contactName),
    channel: { type: str(channel.type, 32), identifier: str(channel.identifier, 256) },
    closed: bool(item.closed),
    assigned_user_uid: str(item.assignedUserUid, 64),
    location_uid: str(item.locationUid, 64),
    last_item_at: str(item.lastItemAt, 64),
    created_at: str(item.createdAt, 64),
    updated_at: str(item.updatedAt, 64),
  };
}

export function sanitizeMessage(raw: unknown) {
  const item = obj(raw);
  const body = shortText(item.body, MESSAGE_BODY_MAX);
  const items = arr(item.items);
  return {
    uid: str(item.uid, 64),
    created_at: str(item.createdAt, 64),
    contact_name: str(item.contactName),
    /**
     * The Podium user who sent it, when Podium names one. Not a direction marker:
     * customer messages have it null, but so do many of the team's own (automated
     * or API sends). items[].source_type (inbound = customer, outbound = the team) says who wrote it.
     */
    sender_uid: str(item.senderUid, 64),
    body: body.text,
    body_truncated: body.truncated,
    failure_reason: str(item.failureReason),
    items: items.slice(0, 10).map((entry) => {
      const part = obj(entry);
      const text = shortText(part.body, MESSAGE_BODY_MAX);
      return {
        type: str(part.type, 64),
        body: text.text,
        body_truncated: text.truncated,
        delivery_status: str(part.deliveryStatus, 64),
        source_type: str(part.sourceType, 64),
        attachment_content_type: str(part.attachmentContentType, 128),
        created_at: str(part.createdAt, 64),
      };
    }),
    items_count: items.length,
  };
}

export function sanitizeCall(raw: unknown) {
  const item = obj(raw);
  return {
    uid: str(item.uid, 64),
    status: str(item.status, 64),
    event_type: str(item.eventType, 32),
    direction: str(item.direction, 16),
    customer_phone: str(item.customerPhoneNumber, 32),
    location_phone: str(item.locationPhoneNumber, 32),
    location_uid: str(item.locationUid, 64),
    user_uid: str(item.userUid, 64),
    contact_uid: str(obj(item.contact).uid, 64),
    conversation_uid: str(item.conversationUid, 64),
    duration_seconds: num(item.durationSeconds),
    has_voicemail: bool(item.hasVoicemail),
    voicemail_seconds: num(obj(item.voicemail).durationSeconds),
    handled_by_ai: bool(item.handledByAi),
    is_private: bool(item.isPrivate),
    created_at: str(item.createdAt, 64),
    started_at: str(item.startedAt, 64),
    ended_at: str(item.endedAt, 64),
  };
}

/** Voicemail transcript only; the signed recording URL is never returned. */
export function sanitizeVoicemail(raw: unknown) {
  const item = obj(raw);
  const transcript = shortText(item.transcript, VOICEMAIL_TRANSCRIPT_MAX);
  return { uid: str(item.uid, 64), duration_seconds: num(item.durationSeconds), transcript: transcript.text, transcript_truncated: transcript.truncated };
}
