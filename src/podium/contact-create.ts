import { z } from "zod";
import { STORED_DRAFT_ID_PATTERN } from "./draft-store.js";
import { PodiumApiError } from "./errors.js";

export const CREATE_TOOL = "podium_create_contact";

const address = z.strictObject({
  line1: z.string().max(256).optional(),
  line2: z.string().max(256).optional(),
  city: z.string().max(128).optional(),
  state: z.string().max(64).optional(),
  postal_code: z.string().max(32).optional(),
  country: z.string().max(64).optional(),
});

const phoneFormat = /^[+0-9 ().-]+$/;
const proposal = z.strictObject({
  name: z.string().min(1).max(256),
  location_uids: z.array(z.string().uuid()).min(1).max(20),
  phone: z.string().min(7).max(32).regex(phoneFormat).optional(),
  email: z.string().email().max(256).optional(),
  address: address.optional(),
});

export const contactProposal = proposal.refine(fields => !!fields.name.trim() && !!(fields.phone || fields.email));

export const createInput = proposal.partial().extend({
  confirm: z.boolean().optional(),
  draft_id: z.string().regex(STORED_DRAFT_ID_PATTERN).optional(),
});
export type CreateContactInput = z.infer<typeof createInput>;

const uid = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const text = (max: number) => z.string().max(max).nullish();
const identifier = z.string().trim().min(1).max(256);
const updateIdentifier = z.string().max(256).trim().min(1);
const locations = z.array(z.object({ uid })).max(50);
const contactAddress = z.object({
  addressLine1: text(512), addressLine2: text(512), city: text(128),
  state: text(64), postalCode: text(32), country: text(64),
}).refine(value => Object.keys(value).length > 0).nullish();
// Validate before display limits can truncate a channel, location or current value.
const record = z.object({
  uid,
  name: z.string().max(512).nullable(),
  channels: z.array(z.object({
    type: z.string().trim().min(1).max(32),
    identifier,
  }).refine(({ type, identifier }) => {
    // Never let digit stripping turn arbitrary provider text into a match.
    if (/^(phone|sms|text)$/i.test(type)) return phoneFormat.test(identifier) && /[0-9]/.test(identifier);
    if (/^email$/i.test(type)) return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(identifier);
    return true;
  })).min(1).max(20),
  locations,
  address: contactAddress,
});

const updateRecord = z.object({
  uid,
  name: z.string().max(512).nullable(),
  channels: z.array(z.object({
    type: z.union([z.string().max(32), z.null()]).optional(),
    identifier: updateIdentifier,
  })).max(20),
  locations,
});

export function checkedMatch(data: unknown, changingAddress: boolean) {
  const parsed = record.safeParse(data);
  if (!parsed.success || (changingAddress && parsed.data.address === undefined)) {
    throw new PodiumApiError("Incomplete Podium contact lookup. Nothing was changed.");
  }
  return parsed.data;
}

/** Validates a raw contact for an update before display limits shorten it. */
export function checkedUpdate(data: unknown, changingAddress: boolean, allowEmptyChannels: boolean) {
  const parsed = updateRecord.safeParse(data);
  const raw = data && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : null;
  const addressOk = !changingAddress || Boolean(raw && "address" in raw && contactAddress.safeParse(raw.address).success);
  if (!parsed.success || (!allowEmptyChannels && parsed.data.channels.length === 0) || !addressOk) {
    throw new PodiumApiError("Podium's contact record is incomplete or over the limits this server can compare, so the contact must be edited in Podium.");
  }
}
