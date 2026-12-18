/**
 * Request field names a provider error may mention. Only these fixed names can
 * appear in a diagnostic, so the provider's own text never leaves the client.
 */
const KNOWN_FIELDS = [
  "title", "date_start", "date_end", "record_type_name", "record_type", "related", "owners",
  "description", "priority", "is_completed", "primary", "note", "status_name", "sales_rep", "source_name",
  "first_name", "last_name", "company", "email", "address_line1", "city", "state_text", "zip",
  // Work order create fields.
  "customer", "location", "items", "item_type", "uom", "labor", "quantity", "customer_note", "internal_note",
  "all_day", "all_day_start_date", "all_day_end_date", "total_line_item_cost", "total_line_item_price",
] as const;
const ENVELOPE_KEYS = ["message", "error", "errors", "detail", "description", "code"];

/** Known request fields named in the provider's error text, or as keys of an `errors` object. */
function mentionedFields(text: string, errorKeys: string[]): string[] {
  const found = KNOWN_FIELDS.filter((field) => {
    // A field name counts as a whole word; "record_type" does not match inside "record_type_name".
    const word = new RegExp(`(^|[^a-z0-9_-])${field}($|[^a-z0-9_-])`);
    return word.test(text) || errorKeys.includes(field);
  });
  return found.filter((field) => !(field === "record_type" && found.includes("record_type_name")));
}

/** Only fixed diagnostic summaries leave the client; provider bodies stay private. */
export function providerDiagnostic(body: string, apiKey: string): string | undefined {
  let value: unknown;
  try { value = JSON.parse(body.replaceAll(apiKey, "[REDACTED]")); }
  catch {
    // Not JSON (HTML or plain text): only report which known fields it names.
    const fields = mentionedFields(body.slice(0, 16_384).toLowerCase(), []);
    return fields.length ? `Provider diagnostic: the error mentions ${fields.join(", ")}.` : undefined;
  }
  const messages: string[] = [];
  const errorKeys: string[] = [];
  const collect = (item: unknown, depth = 0): void => {
    if (depth > 3) return;
    if (typeof item === "string") messages.push(item.slice(0, 2000));
    else if (Array.isArray(item)) item.slice(0, 20).forEach((entry) => collect(entry, depth + 1));
    else if (item && typeof item === "object") {
      const row = item as Record<string, unknown>;
      for (const key of ENVELOPE_KEYS) collect(row[key], depth + 1);
      // Validation errors are often keyed by field: { errors: { owners: ["..."] } }.
      const errors = row.errors;
      if (errors && typeof errors === "object" && !Array.isArray(errors)) {
        for (const [key, child] of Object.entries(errors as Record<string, unknown>).slice(0, 50)) {
          if (["message", "error", "detail", "code"].includes(key)) continue;
          errorKeys.push(key.toLowerCase());
          collect(child, depth + 2);
        }
      }
    }
  };
  collect(value);
  const text = messages.join(" ").toLowerCase();
  const fields = mentionedFields(text, errorKeys);
  const suffix = fields.length ? ` The error mentions ${fields.join(", ")}.` : "";
  const summary = summarize(text);
  if (summary) return `Provider diagnostic: ${summary}.${suffix}`;
  return fields.length ? `Provider diagnostic: the error mentions ${fields.join(", ")}.` : undefined;
}

/** Longest provider text kept on a rejected write (shown only for a rejected work order create). */
export const PROVIDER_TEXT_MAX = 300;

/**
 * The provider's own error text, for the one place that shows it (a rejected
 * work order create): the message fields of a JSON body (an `errors` object as
 * "field: message"), or the text of a non-JSON body without HTML tags. The API
 * key is redacted, control characters and repeated spaces collapsed, and the
 * result cut to PROVIDER_TEXT_MAX characters. It is untrusted text.
 */
export function providerMessage(body: string, apiKey: string, max = PROVIDER_TEXT_MAX): string | undefined {
  const redacted = apiKey ? body.split(apiKey).join("[REDACTED]") : body;
  let text: string;
  try {
    const value: unknown = JSON.parse(redacted);
    const parts: string[] = [];
    const collect = (item: unknown, depth = 0): void => {
      if (depth > 3 || parts.join(" ").length > max) return;
      if (typeof item === "string") parts.push(item);
      else if (typeof item === "number" || typeof item === "boolean") parts.push(String(item));
      else if (Array.isArray(item)) item.slice(0, 20).forEach((entry) => collect(entry, depth + 1));
      else if (item && typeof item === "object") {
        const row = item as Record<string, unknown>;
        for (const key of ENVELOPE_KEYS) if (key !== "errors") collect(row[key], depth + 1);
        const errors = row.errors;
        if (Array.isArray(errors)) collect(errors, depth + 1);
        else if (errors && typeof errors === "object") {
          for (const [key, child] of Object.entries(errors as Record<string, unknown>).slice(0, 20)) {
            const before = parts.length;
            collect(child, depth + 2);
            parts.push(`${key}: ${parts.splice(before).join(" ")}`);
          }
        }
      }
    };
    collect(value);
    text = parts.length ? parts.join(" ") : JSON.stringify(value);
  } catch {
    text = redacted.replace(/<[^>]*>/g, " ");
  }
  text = text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!text || text === "{}" || text === "null") return undefined;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function summarize(text: string): string | undefined {
  if (/(status|workflow)/.test(text) && /(invalid|unknown|not found|not valid|does not exist)/.test(text)) return "invalid or unknown workflow/status";
  if (/(record_type|task type)/.test(text) && /(invalid|unknown|not found|not valid|does not exist)/.test(text)) return "invalid or unknown record/task type";
  if (/(required|missing)/.test(text)) return "a required field is missing";
  if (/(permission|forbidden|access denied|not authorized)/.test(text)) return "insufficient access permissions";
  if (/(not editable|cannot.*edit|not.*allowed.*edit)/.test(text)) return "record cannot be edited";
  if (/(invalid|not (a )?valid|validation|unprocessable)/.test(text)) return "request validation failed";
  if (/(not found|does not exist)/.test(text)) return "record or endpoint was not found";
  if (/(rate limit|too many requests)/.test(text)) return "request rate limit reached";
  return undefined;
}

export class JobNimbusApiError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly diagnostic?: string,
    public readonly writeOutcomeUnknown = false,
    /** A POST or PUT that JobNimbus answered with a definite 4xx rejection: nothing was changed. */
    public readonly writeRejected = false,
    /** The provider's own bounded, key-redacted error text on a rejected write; never part of safeJobNimbusErrorMessage. */
    public readonly providerText?: string,
  ) {
    super(message);
    this.name = "JobNimbusApiError";
  }
}

export function safeJobNimbusErrorMessage(error: unknown): string {
  if (error instanceof JobNimbusApiError) {
    let message = error.message;
    if (error.status === 401) message = "JobNimbus rejected the credential (401). Verify or rotate the API key.";
    else if (error.status === 403) message = "JobNimbus denied this operation (403). Check the API key Access Profile.";
    else if (error.status === 429) message = "JobNimbus rate-limited the request (429). Wait before another request.";
    else if (error.writeRejected && error.status !== undefined) message = `JobNimbus rejected the write with HTTP ${error.status}.`;
    else if (error.status !== undefined) message = `JobNimbus request failed with HTTP ${error.status}.`;
    const outcome = error.writeRejected
      ? "JobNimbus rejected this write, so nothing was changed. Correct the request before trying again."
      : error.writeOutcomeUnknown ? "Write outcome is unconfirmed. Read the record before any retry; do not automatically repeat this write." : undefined;
    return [message, error.diagnostic, outcome].filter(Boolean).join(" ");
  }
  if (error instanceof Error && error.name === "AbortError") return "JobNimbus did not respond before the configured timeout.";
  return "Unexpected JobNimbus request failure.";
}
