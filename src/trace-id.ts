import { AsyncLocalStorage } from "node:async_hooks";

/**
 * One trace id per MCP tool call. The remote
 * server writes it on the call's `tool_usage` row and on every `audit_log` row
 * written while the call runs, so the rows of one call can be joined. It is
 * never shown in a tool answer. The local stdio server has no D1, so there it
 * is created and never stored.
 *
 * It lives in an AsyncLocalStorage context opened per tool call, as the
 * request counter does (src/request-count.ts), so concurrent calls never mix.
 */

const storage = new AsyncLocalStorage<string>();

/** Runs one tool call with a new trace id (a random UUID). */
export function withTraceId<T>(run: () => T): T {
  return storage.run(crypto.randomUUID(), run);
}

/** The trace id of the current tool call, or null outside one (for example the Podium connect page). */
export function currentTraceId(): string | null {
  return storage.getStore() ?? null;
}
