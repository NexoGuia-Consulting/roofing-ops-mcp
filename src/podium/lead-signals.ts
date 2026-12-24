import { BUSINESS_PROFILE } from "../business/profile.js";
import { JobNimbusApiError, safeJobNimbusErrorMessage } from "../jobnimbus/errors.js";
import { contactAppUrl } from "../jobnimbus/job-context.js";
import { contactLeadSource, type LeadSource } from "../jobnimbus/lead-source.js";
import { officeDateTime } from "../jobnimbus/office-time.js";
import { key } from "../jobnimbus/settings.js";
import { safePodiumErrorMessage } from "./errors.js";

/**
 * Lead signals on a Podium conversation (read-only).
 *
 * Podium has no lead source. Its contacts carry an attribute set by the
 * JobNimbus-Podium integration (label from the business profile, `JNID` by
 * default), whose value is the JobNimbus contact jnid. That link gives the
 * JobNimbus contact and its lead source.
 */

/** The label of the Podium contact attribute that holds the JobNimbus jnid, matched loosely with `key()`. */
export const JNID_ATTRIBUTE_LABEL: string = BUSINESS_PROFILE.podium.jobNimbusIdAttribute;
const JNID_KEY = key(JNID_ATTRIBUTE_LABEL);
const JNID_SHAPE = /^[A-Za-z0-9_-]{6,64}$/;

export const LEAD_SIGNALS_NOTE = `Podium has no lead source. channel is how the customer reached the company (phone, text, email), not the marketing source. The lead source comes from the JobNimbus contact linked by the Podium ${JNID_ATTRIBUTE_LABEL} attribute.`;
export const NOT_LINKED_NOTE = "This Podium contact has no JobNimbus link; the person may not be in JobNimbus yet. Check with ops_customer_360 by phone.";
const NOT_FOUND_NOTE = `The Podium ${JNID_ATTRIBUTE_LABEL} attribute names a JobNimbus contact that does not exist or is inactive; check the person in JobNimbus by phone with ops_customer_360.`;
const UNKNOWN_NOTE = "The JobNimbus link could not be checked, so whether this person is in JobNimbus is unknown, not no.";
export const NOT_CONNECTED = "JobNimbus is not connected on this server";

/** The one JobNimbus read lead signals need (a JobNimbusClient in production). */
export interface JobNimbusContactReader { getContactLink(jnid: string): Promise<unknown> }
/** The one Podium read lead signals need (a PodiumClient in production). */
export interface PodiumContactReader { getContactForLink(identifier: string): Promise<{ contact: { attributes: Array<{ label: string | null; value: unknown }> }; linkAttributes: unknown }> }

export type JobNimbusLinkStatus = "linked" | "not_linked" | "not_found" | "error";
export interface JobNimbusContactLink {
  status: JobNimbusLinkStatus;
  jnid: string | null;
  app_url: string | null;
  lead_source: LeadSource | null;
  error?: string;
}

export interface LeadSignals {
  status: "ok" | "partial" | "error";
  channel: string | null;
  first_contact_at: string | null;
  first_contact_at_local: string | null;
  jobnimbus_contact: JobNimbusContactLink;
  note: string;
  error?: string;
}

/** Conversation fields lead signals use (the sanitized conversation). */
export interface ConversationFields { channel: { type: string | null }; created_at: string | null }

const isRow = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * The JobNimbus contact jnid on a Podium contact: the value of the first
 * attribute whose label is JNID_ATTRIBUTE_LABEL (case, spaces and punctuation ignored), only
 * when it is a string shaped like a JobNimbus id (JNID_SHAPE); else null.
 */
export function jobnimbusJnidFromAttributes(attributes: unknown): string | null {
  if (!Array.isArray(attributes)) return null;
  const found = attributes.find((entry) => isRow(entry) && typeof entry.label === "string" && key(entry.label) === JNID_KEY);
  if (!isRow(found) || typeof found.value !== "string") return null;
  const value = found.value.trim();
  return JNID_SHAPE.test(value) ? value : null;
}

/**
 * Reads the linked JobNimbus contact (one GET) and keeps only its link status
 * and lead source. HTTP 404 or an inactive contact → not_found; any other
 * failure, or a body that is not that contact → error (unknown, never "not in JobNimbus").
 */
export async function readJobNimbusContactLink(jobnimbus: JobNimbusContactReader | undefined, jnid: string): Promise<JobNimbusContactLink> {
  const unknown = (error: string): JobNimbusContactLink => ({ status: "error", jnid, app_url: contactAppUrl(jnid), lead_source: null, error });
  if (!jobnimbus) return unknown(NOT_CONNECTED);
  let raw: unknown;
  try {
    raw = await jobnimbus.getContactLink(jnid);
  } catch (error) {
    if (error instanceof JobNimbusApiError && error.status === 404) return { status: "not_found", jnid, app_url: null, lead_source: null };
    return unknown(safeJobNimbusErrorMessage(error));
  }
  // A body that does not echo the asked jnid proves nothing about the contact: unknown, not absent.
  if (!isRow(raw) || raw.jnid !== jnid) return unknown("JobNimbus returned an invalid contact record.");
  if (raw.is_active === false) return { status: "not_found", jnid, app_url: null, lead_source: null };
  return { status: "linked", jnid, app_url: contactAppUrl(jnid), lead_source: contactLeadSource(raw) };
}

function firstContact(createdAt: string | null): { utc: string | null; local: string | null } {
  if (!createdAt) return { utc: null, local: null };
  const ms = Date.parse(createdAt);
  return { utc: createdAt, local: Number.isFinite(ms) ? officeDateTime(Math.floor(ms / 1000)) : null };
}

const noteFor = (status: JobNimbusLinkStatus) =>
  status === "not_linked" ? `${LEAD_SIGNALS_NOTE} ${NOT_LINKED_NOTE}`
    : status === "not_found" ? `${LEAD_SIGNALS_NOTE} ${NOT_FOUND_NOTE}`
      : status === "error" ? `${LEAD_SIGNALS_NOTE} ${UNKNOWN_NOTE}`
        : LEAD_SIGNALS_NOTE;

/**
 * Builds the section from what was read. `contact` is the Podium contact (or
 * the error of its read); `jobnimbusContact` the link read (null when there was
 * no jnid to read). No name, phone or email goes into the section.
 */
export function leadSignals(
  conversation: ConversationFields,
  contact: { ok: true; attributes: unknown } | { ok: false; error: string },
  jobnimbusContact: JobNimbusContactLink | null,
): LeadSignals {
  const first = firstContact(conversation.created_at);
  const base = { channel: conversation.channel.type, first_contact_at: first.utc, first_contact_at_local: first.local };
  if (!contact.ok) {
    const link: JobNimbusContactLink = { status: "error", jnid: null, app_url: null, lead_source: null, error: "The Podium contact could not be read." };
    return { status: "error", ...base, jobnimbus_contact: link, note: noteFor("error"), error: contact.error };
  }
  const link: JobNimbusContactLink = jobnimbusContact ?? { status: "not_linked", jnid: null, app_url: null, lead_source: null };
  return { status: link.status === "error" ? "partial" : "ok", ...base, jobnimbus_contact: link, note: noteFor(link.status) };
}

/**
 * The two reads behind `lead_signals`: the Podium contact of the conversation
 * (Podium accepts a conversation uid as a contact identifier) and, only when it
 * carries a JNID, the JobNimbus contact. At most two upstream requests; each
 * read fails on its own and never throws.
 */
export async function readLeadSignals(
  conversationUid: string,
  conversation: ConversationFields,
  podium: PodiumContactReader,
  jobnimbus: JobNimbusContactReader | undefined,
): Promise<LeadSignals> {
  let attributes: unknown;
  try {
    attributes = (await podium.getContactForLink(conversationUid)).linkAttributes;
  } catch (error) {
    return leadSignals(conversation, { ok: false, error: safePodiumErrorMessage(error) }, null);
  }
  const jnid = jobnimbusJnidFromAttributes(attributes);
  const link = jnid === null ? null : await readJobNimbusContactLink(jobnimbus, jnid);
  return leadSignals(conversation, { ok: true, attributes }, link);
}
