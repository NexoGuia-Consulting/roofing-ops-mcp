/** Podium errors. Messages are fixed English summaries; tokens and raw bodies never leave the client. */

export class PodiumApiError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    /** Allowlisted provider code. */
    public readonly diagnostic?: string,
    public readonly writeOutcomeUnknown = false,
  ) {
    super(message);
    this.name = "PodiumApiError";
  }
}

/** Only a resource GET that answers 404 with `resource_not_found` and no record data. */
export class MissingResourceError extends PodiumApiError {}

/** No company Podium connection is stored (or it was cleared). */
export class PodiumNotConnectedError extends PodiumApiError {
  constructor(message = "Podium is not connected yet. A Podium admin must open /podium/connect on this MCP server.") {
    super(message);
    this.name = "PodiumNotConnectedError";
  }
}

const KNOWN_CODES = new Set([
  "bad_request",
  "internal_server_error",
  "invalid_header_version",
  "invalid_request_values",
  "invalid_cursor",
  "rate_limit",
  "resource_not_found",
  "route_not_found",
  "unauthenticated",
  "unauthorized",
]);

/** Only known codes may leave the client. Free text can echo customer data. */
export function podiumFailure(body: string): { diagnostic?: string; missing: boolean } {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return { missing: false };
  }
  if (!value || typeof value !== "object") return { missing: false };
  const record = value as Record<string, unknown>;
  if (typeof record.code !== "string" || !KNOWN_CODES.has(record.code)) return { missing: false };
  return {
    diagnostic: `Podium error code=${record.code}.`,
    // The client accepts both wrapped and bare records on successful reads.
    missing: record.code === "resource_not_found" && record.data == null && !("uid" in record || "channels" in record),
  };
}

export function safePodiumErrorMessage(error: unknown): string {
  if (error instanceof PodiumNotConnectedError) return error.message;
  if (error instanceof PodiumApiError) {
    let message = error.message;
    if (error.writeOutcomeUnknown) {
      message = error.status === undefined ? "No usable response from Podium." : `Podium returned HTTP ${error.status}.`;
    } else if (error.status === 401) message = "Podium rejected the stored connection (401). A Podium admin must reconnect at /podium/connect.";
    else if (error.status === 403) message = "Podium denied this operation (403). The app is missing the OAuth scope, or the Podium user who connected it has no permission for this section or location.";
    else if (error instanceof MissingResourceError) message = "Podium did not find that record (404). Check the exact uid, phone (+15555555555) or email.";
    else if (error.status === 404) message = "Podium answered HTTP 404. This does not show whether the record exists.";
    else if (error.status === 429) message = "Podium rate-limited the request (429, about 300 requests per minute). Wait before another request.";
    else if (error.status !== undefined && error.status >= 500) message = `Podium had a server error (HTTP ${error.status}).`;
    else if (error.status !== undefined) message = `Podium request failed with HTTP ${error.status}.`;
    return [
      message,
      error.diagnostic,
      error.writeOutcomeUnknown
        ? "Write outcome is unconfirmed. Podium may have applied the change. Check Podium before any retry and do not automatically repeat this write (a message could be sent twice)."
        : undefined,
    ].filter(Boolean).join(" ");
  }
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) return "Podium did not respond before the configured timeout.";
  return "Unexpected Podium request failure.";
}
