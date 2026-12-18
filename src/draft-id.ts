/**
 * The draft_id that ties a confirmed write to the draft the user approved.
 * Used by jobnimbus_create_contact, jobnimbus_create_job,
 * jobnimbus_update_job and jobnimbus_create_work_order: the draft returns it,
 * and confirm=true is accepted only with the same id rebuilt from the current
 * fields. It detects a changed draft; it is not a security token.
 * Podium drafts do not use it: podium_send_message stores its drafts on the
 * server with a random id (src/podium/draft-store.ts), and an id of this form
 * only gets the answer that it is not a stored message draft. draftHash of the
 * stored message content is the repeat-send key in the audit target.
 */

/** Shape of a draft_id: "d" and 8 hex digits. */
export const DRAFT_ID_PATTERN = /^d[0-9a-f]{8}$/;

/** FNV-1a (32-bit) over the JSON of the parts. Its output must never change: ids from drafts already shown, and audit targets already written, must still match. */
export function draftHash(parts: unknown[]): string {
  const text = JSON.stringify(parts);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `d${hash.toString(16).padStart(8, "0")}`;
}
