/** Legacy content hash, also used in Podium repeat-send audit targets. */
export const DRAFT_ID_PATTERN = /^d[0-9a-f]{8}$/;

/** Recognize legacy ids to return a safe refusal. Only new ids can be reserved. */
export const JOBNIMBUS_DRAFT_ID_PATTERN = /^d[0-9a-f]{8}(?:_[0-9a-f]{32})?$/;

/** Stable FNV-1a fingerprint for detecting changes. Never authorizes a write. */
export function draftHash(parts: unknown[]): string {
  const text = JSON.stringify(parts);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `d${hash.toString(16).padStart(8, "0")}`;
}
