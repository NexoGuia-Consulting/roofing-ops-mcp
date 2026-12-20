import { draftHash } from "../draft-id.js";
import { JobNimbusApiError } from "./errors.js";

export const CONFIRMATION_TTL_MS = 15 * 60_000;
export const CONFIRMATION_ACTIONS = ["create_contact", "create_job", "create_work_order", "update_job", "update_contact"] as const;
type Action = typeof CONFIRMATION_ACTIONS[number];

/** Bound to one server locally or to the authenticated coworker on D1. */
export interface ConfirmationStore {
  save(key: string): Promise<void>;
  consume(key: string): Promise<boolean>;
}

export function localConfirmations(now: () => number = () => Date.now()): ConfirmationStore {
  const pending = new Map<string, number>();
  return {
    async save(key) {
      const at = now();
      for (const [id, expiry] of pending) if (expiry <= at) pending.delete(id);
      pending.set(key, at + CONFIRMATION_TTL_MS);
    },
    async consume(key) {
      // No yield between the expiry check and removal.
      const expiry = pending.get(key);
      return expiry !== undefined && expiry > now() && pending.delete(key);
    },
  };
}

/** Bind the entire validated change, even if two short fingerprints collide. */
async function storageKey(id: string, action: Action, parts: unknown[]) {
  const data = new TextEncoder().encode(JSON.stringify([id, action, parts]));
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

const unavailable = () => new JobNimbusApiError("Draft storage is unavailable. This call sent no write. Check JobNimbus before requesting a new draft.");

/** A changed preview gets a fresh id. Only reserve() may authorize a write. */
export async function confirmation(
  store: ConfirmationStore, action: Action, parts: unknown[], input: { confirm: boolean; draft_id?: string },
) {
  const fingerprint = draftHash(parts);
  if (input.confirm && input.draft_id === fingerprint) {
    throw new JobNimbusApiError("This older draft has no single-use authorization. This call sent no write. Check JobNimbus for a previous attempt, then request a new draft and approval if needed.");
  }
  const changed = input.confirm && !input.draft_id?.startsWith(fingerprint + "_");
  const issue = !input.confirm || changed;
  const id = issue ? fingerprint + "_" + crypto.randomUUID().replaceAll("-", "") : input.draft_id!;
  const key = await storageKey(id, action, parts);
  if (issue) {
    try { await store.save(key); } catch { throw unavailable(); }
  }
  return {
    id, changed,
    async reserve() {
      let consumed: boolean;
      try { consumed = !issue && await store.consume(key); } catch { throw unavailable(); }
      if (consumed !== true) {
        throw new JobNimbusApiError("This draft is already used, expired or invalid for this user and change. This call sent no write. Check JobNimbus for a previous attempt before requesting a new draft and approval.");
      }
    },
  };
}
