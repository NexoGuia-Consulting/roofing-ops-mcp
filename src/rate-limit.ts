/**
 * Per-person limits on tool calls. Before a tool runs, the remote server counts
 * the call in one bucket (`read`, `write` or `text`; the table is
 * TOOL_LIMIT_RULES in src/mcp/permissions.ts) against the person's verified
 * email, with one Workers Rate Limiting binding per bucket. Over the limit, the
 * tool does not run, so nothing reaches JobNimbus or Podium, and the call gets
 * an error that says which limit and to wait.
 *
 * A safety brake on loops, not an access control (access is already limited to
 * the accounts in USER_ROLES): when a binding is missing or fails, the call
 * goes on (fail open). The local stdio server has no binding and no limiter.
 */

import { limitBucket, PERSON_LIMITS_PER_MINUTE, type LimitBucket } from "./mcp/permissions.js";

/** The one method of a Workers Rate Limiting binding (`RateLimit` in @cloudflare/workers-types) that the limiter uses. */
export interface RateLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/** One binding per bucket; a bucket without one is not limited. */
export type LimitBindings = Partial<Record<LimitBucket, RateLimitBinding | undefined>>;

/** The answer a refused call gets instead of its tool's answer. */
export interface LimitRefusal {
  isError: true;
  content: { type: "text"; text: string }[];
  /** Only for the card's Send (podium_send_approved_message): the card reads `status` to say "Not sent". */
  structuredContent?: { status: "not_sent"; note: string };
}

/**
 * Decides, before a tool runs, whether this call may go on: undefined lets it
 * run; a refusal is the answer to give instead. `input` is the call's first
 * handler argument (its parsed arguments).
 */
export type CallLimiter = (tool: string, input: unknown) => Promise<LimitRefusal | undefined>;

const WHAT: Record<LimitBucket, string> = {
  read: "tool calls that read",
  write: "writes to JobNimbus or Podium",
  text: "Podium texts or emails to customers",
};

/** The card's Send button; its draft is sent by this call itself, with no confirm argument. */
const CARD_SEND_TOOL = "podium_send_approved_message";

function confirmsDraft(tool: string, input: unknown): boolean {
  if (tool === CARD_SEND_TOOL) return true;
  return input !== null && typeof input === "object" && (input as { confirm?: unknown }).confirm === true;
}

/** The refusal: which limit and its number, that nothing was sent or changed, and to wait instead of retrying. */
export function limitRefusal(bucket: LimitBucket, tool: string, input: unknown): LimitRefusal {
  const draft = confirmsDraft(tool, input) ? " The draft was not used: it can still be confirmed until it expires." : "";
  const text = `Per-person limit reached: at most ${PERSON_LIMITS_PER_MINUTE[bucket]} ${WHAT[bucket]} per minute for each person (the ${bucket} limit). This call did not run, so nothing was sent or changed.${draft} Wait about a minute before trying again, and do not retry in a loop.`;
  return {
    isError: true,
    content: [{ type: "text", text }],
    ...(tool === CARD_SEND_TOOL ? { structuredContent: { status: "not_sent" as const, note: text } } : {}),
  };
}

/**
 * The limiter of one signed-in person. `key` is their verified email in lower
 * case. `onRefused` records the refusal (the `rate_limited` audit row); if it
 * fails, the call is still refused.
 */
export function personLimiter(bindings: LimitBindings, key: string, onRefused?: (bucket: LimitBucket) => Promise<void>): CallLimiter {
  return async (tool, input) => {
    const bucket = limitBucket(tool, input);
    const binding = bindings[bucket];
    if (!binding) return undefined;
    let allowed: boolean;
    try {
      const outcome = await binding.limit({ key });
      // Only a clear "no" refuses: an answer of any other shape lets the call go on.
      allowed = !(outcome !== null && typeof outcome === "object" && outcome.success === false);
    } catch {
      return undefined;
    }
    if (allowed) return undefined;
    try {
      await onRefused?.(bucket);
    } catch {
      // The refusal stands without its audit row.
    }
    return limitRefusal(bucket, tool, input);
  };
}
