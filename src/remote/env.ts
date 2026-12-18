import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

/** Bindings and secrets of the remote (Cloudflare Workers) deployment. */
export interface RemoteEnv {
  /** KV namespace used by @cloudflare/workers-oauth-provider. */
  OAUTH_KV: KVNamespace;
  /** D1 database holding the write audit log (audit_log), the tool usage log (tool_usage) and the stored Podium drafts (pending_drafts). */
  AUDIT_DB: D1Database;
  /** Injected by OAuthProvider into the default handler. */
  OAUTH_PROVIDER: OAuthHelpers;

  /** Secret: JobNimbus API key used for every coworker. */
  JOBNIMBUS_API_KEY: string;
  /** Secret: Cloudflare Access for SaaS (OIDC) application client ID. */
  ACCESS_CLIENT_ID: string;
  /** Secret: Cloudflare Access for SaaS (OIDC) application client secret. */
  ACCESS_CLIENT_SECRET: string;
  /** Public https origin of this Worker, e.g. https://roofing-ops-mcp.example */
  PUBLIC_URL: string;
  /** Issuer URL shown by the Access for SaaS OIDC application. */
  ACCESS_ISSUER: string;
  /** Secret: 32+ random characters used to sign remembered consent cookies. */
  CONSENT_SECRET: string;
  /**
   * JSON object mapping lower-case work emails to a profile, e.g.
   * {"rep1@summit-roofing.example":"ops","teammate@summit-roofing.example":"readonly"}.
   * Anyone not listed is refused even after signing in.
   */
  USER_ROLES: string;

  /** Secret (optional): Podium app client ID. Podium tools appear only when ID, secret and token key are all set. */
  PODIUM_CLIENT_ID?: string;
  /** Secret (optional): Podium app client secret. */
  PODIUM_CLIENT_SECRET?: string;
  /** Secret (optional): 32+ random characters that encrypt the stored Podium tokens (AES-GCM). */
  PODIUM_TOKEN_KEY?: string;
  /** Secret (optional): comma-separated emails allowed to open /podium/connect. */
  PODIUM_ADMINS?: string;
  /** Optional: value of the podium-version header (empty = Podium's latest). */
  PODIUM_API_VERSION?: string;
  /** Optional: space-separated OAuth scopes to request (defaults in src/remote/podium-routes.ts). */
  PODIUM_SCOPES?: string;

  /**
   * Optional: more HTTPS hosts that may receive a sign-in, besides the built-in list in
   * src/remote/redirect-allowlist.ts (exact host names, separated by commas or spaces, e.g.
   * "insiders.vscode.dev,vscode.dev"; every address a client registers must be allowed). Set it with `wrangler secret put` so a deploy keeps it
   * (docs/REMOTE_DEPLOY.md, "An app cannot connect"). Entries that are not plain host names are ignored.
   */
  EXTRA_REDIRECT_HOSTS?: string;

  /** Optional: git commit of this deploy, passed with `wrangler deploy --var BUILD_COMMIT:<short sha>`; shown by ops_connection_info. */
  BUILD_COMMIT?: string;

  JOBNIMBUS_TIMEOUT_MS?: string;
  JOBNIMBUS_MAX_RESPONSE_BYTES?: string;
  JOBNIMBUS_MAX_PAGE_SIZE?: string;

  /**
   * Workers Rate Limiting bindings (`ratelimits` in wrangler.jsonc): per-person limits per
   * minute on tool calls that read, write, and send Podium texts (src/rate-limit.ts). Optional: a missing
   * binding leaves its bucket unlimited (fail open).
   */
  READ_LIMITER?: RateLimit;
  WRITE_LIMITER?: RateLimit;
  TEXT_LIMITER?: RateLimit;
}

/** What the OAuth grant stores for each signed-in coworker (encrypted at rest by the library). */
export interface RemoteProps {
  email: string;
  name: string | null;
}
