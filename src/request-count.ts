import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Counts the upstream HTTP requests (JobNimbus and Podium, retries included)
 * made while one MCP tool call runs. The free Cloudflare Workers plan allows
 * 50 subrequests per incoming request, so a call that passes
 * REQUEST_WARNING_THRESHOLD gets a warning in its result.
 *
 * The count lives in an AsyncLocalStorage context opened per tool call, so
 * concurrent calls (stdio, or several calls in one HTTP batch) never mix.
 */

export const REQUEST_WARNING_THRESHOLD = 40;
export const WORKERS_FREE_SUBREQUEST_LIMIT = 50;

interface Counter { count: number }
const storage = new AsyncLocalStorage<Counter>();

/** Runs one tool call with its own upstream request counter. */
export function withRequestCounter<T>(run: () => T): T {
  return storage.run({ count: 0 }, run);
}

/** Records one upstream HTTP request (every attempt counts). No-op outside a tool call. */
export function countUpstreamRequest(): void {
  const counter = storage.getStore();
  if (counter) counter.count += 1;
}

/** Upstream requests made so far in the current tool call (0 outside one). */
export function upstreamRequestCount(): number {
  return storage.getStore()?.count ?? 0;
}

/** The warning text for the current call, or undefined while at or under the threshold. */
export function requestCountWarning(): string | undefined {
  const count = upstreamRequestCount();
  if (count <= REQUEST_WARNING_THRESHOLD) return undefined;
  return `This call made ${count} upstream requests; the server allows about ${WORKERS_FREE_SUBREQUEST_LIMIT} per call, so further reads in one call may fail. Narrow the next request (one workflow or status, a shorter date range, a lower limit, or a specific job).`;
}

/**
 * Adds the request-count warning to a successful tool result object: appended
 * to its `warnings` array when it has one, else as a new `warnings` array.
 * (`request_count_warning` if `warnings` is not an array). Non-object results
 * are returned unchanged.
 */
export function withRequestWarning<T>(value: T): T {
  const warning = requestCountWarning();
  if (!warning || value === null || typeof value !== "object" || Array.isArray(value)) return value;
  const row = value as Record<string, unknown>;
  if (row.warnings !== undefined && !Array.isArray(row.warnings)) return { ...row, request_count_warning: warning } as T;
  return { ...row, warnings: [...((row.warnings as unknown[] | undefined) ?? []), warning] } as T;
}
