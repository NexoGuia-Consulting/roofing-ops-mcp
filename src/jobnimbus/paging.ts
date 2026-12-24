/**
 * After each JobNimbus list page a bounded scan is more, complete, or a cut
 * page: shorter than requested while the count says more rows exist.
 */
export type ScanEnd = "more" | "complete" | "cut_page";
export type ScanStop = "page_limit" | "cut_page";

/** Shared cut-page warning. `records` is the plural label, e.g. "jobs". */
export function cutPageWarning(records: string): string {
  return `JobNimbus returned fewer ${records} than its own count, so some were not read and counts are a lower bound. Repeat the same call.`;
}

/** Page-limit text stays as each caller wrote it; a cut page uses the shared wording. */
export function scanStopWarning(stopped: ScanStop | null | undefined, pageLimitText: string, records: string): string | null {
  if (stopped === "cut_page") return cutPageWarning(records);
  if (stopped === "page_limit") return pageLimitText;
  return null;
}

/**
 * Remembers the last count of the scan. A short page uses that page's count,
 * or the last count when this page has none. A full page uses only its own
 * count. A page with no count at all keeps the old short-page rule.
 */
export function scanEnd(size: number) {
  let lastCount: number | null = null;
  return (from: number, received: number, total: number | null): ScanEnd => {
    if (total !== null) lastCount = total;
    if (received >= size) {
      if (total !== null && from + received >= total) return "complete";
      return "more";
    }
    const count = total !== null ? total : lastCount;
    if (count !== null && from + received < count) return "cut_page";
    return "complete";
  };
}

/** True when a one-page ID lookup returned fewer rows than requested and the count is higher. */
export function cutLookup(requested: number, received: number, total: number | null): boolean {
  return received < requested && total !== null && total > received;
}
