/**
 * Usage log hook: one record per MCP tool call with the tool name, start time,
 * duration, outcome and the call's trace id (src/trace-id.ts). Never the
 * arguments or any record text. The remote server stores these rows in D1
 * (src/remote/audit.ts); the local stdio server passes no recorder and
 * records nothing.
 *
 * Recording never affects the call: a recorder that throws or rejects is
 * ignored. (The write audit is separate and stays fail-closed.)
 */

import { currentTraceId } from "./trace-id.js";

export type ToolOutcome = "ok" | "error";

export interface ToolUsage {
  tool: string;
  startedAt: Date;
  durationMs: number;
  outcome: ToolOutcome;
  /** The call's trace id, also written on every audit_log row of the call; null outside a traced call. */
  traceId: string | null;
}

/** Called once per tool call after it finishes. May return a promise; it is awaited but its failure is ignored. */
export type ToolUsageRecorder = (usage: ToolUsage) => void | Promise<void>;

function outcomeOf(result: unknown): ToolOutcome {
  return result !== null && typeof result === "object" && (result as { isError?: unknown }).isError === true ? "error" : "ok";
}

async function recordQuietly(recorder: ToolUsageRecorder, usage: ToolUsage): Promise<void> {
  try {
    await recorder(usage);
  } catch {
    // A usage log failure never fails or changes the tool call.
  }
}

/**
 * Runs one tool handler and reports its usage. A result with `isError: true`
 * or a thrown error counts as "error"; the result or error itself is passed
 * through unchanged.
 */
export async function withToolUsage<T>(
  tool: string,
  recorder: ToolUsageRecorder | undefined,
  run: () => T | Promise<T>,
  now: () => number = Date.now,
): Promise<T> {
  if (!recorder) return run();
  const start = now();
  const traceId = currentTraceId();
  let outcome: ToolOutcome = "error";
  try {
    const result = await run();
    outcome = outcomeOf(result);
    return result;
  } finally {
    await recordQuietly(recorder, {
      tool,
      startedAt: new Date(start),
      durationMs: Math.max(0, Math.round(now() - start)),
      outcome,
      traceId,
    });
  }
}
