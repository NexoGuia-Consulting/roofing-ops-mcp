import {
  type EnvironmentVariables,
  type PermissionProfile,
  type PermissionResolution,
  processEnvironment,
  resolvePermissions,
} from "./mcp/permissions.js";

const DEFAULT_BASE_URL = "https://app.jobnimbus.com/api1";
const OFFICIAL_JOBNIMBUS_HOST = "app.jobnimbus.com";

export interface AppConfig {
  jobNimbusApiKey: string;
  jobNimbusBaseUrl: string;
  requestTimeoutMs: number;
  maxResponseBytes: number;
  maxPageSize: number;
  permissionProfile: PermissionProfile;
  allowedTools: readonly string[];
  allowlistOverride: boolean;
  /** Reported by ops_connection_info. */
  transport?: "stdio" | "streamable-http";
  /** Git commit the running code was deployed from (BUILD_COMMIT), or "unknown". Reported by ops_connection_info. */
  buildCommit?: string;
  /** Set only in demo mode: the account is fictional and in memory (src/demo). */
  demo?: boolean;
}

/** The API key of demo mode. Not a secret: it only opens the demo's in-memory account. */
export const DEMO_API_KEY = "demo-mode-no-credential";

/** OPS_MCP_DEMO: 1 or true turns demo mode on; 0, false or an empty value leaves it off; anything else throws. */
export function parseDemoFlag(raw: string | undefined): boolean {
  const value = raw?.trim().toLowerCase() ?? "";
  if (value === "1" || value === "true") return true;
  if (value === "0" || value === "false" || value === "") return false;
  throw new Error("OPS_MCP_DEMO must be 1 or true (demo mode) or 0 or false (off)");
}

/** A short or full git commit hash from BUILD_COMMIT; anything else is reported as "unknown". */
export function parseBuildCommit(raw: string | undefined): string {
  const value = raw?.trim() ?? "";
  return /^[0-9a-f]{7,40}$/i.test(value) ? value.toLowerCase() : "unknown";
}

function requiredSecret(
  environment: EnvironmentVariables,
  name: string,
): string {
  const value = environment[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function boundedInteger(
  environment: EnvironmentVariables,
  name: string,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const raw = environment[name];
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }

  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(
      `${name} must be an integer between ${minimum} and ${maximum}`,
    );
  }
  return value;
}

/**
 * Accepts only the official JobNimbus public API root:
 * `https://app.jobnimbus.com/api1` (optional trailing slash).
 *
 * Rejects: http, wrong host, non-default ports, credentials, query, hash,
 * and any path other than `/api1`. Default HTTPS port 443 is fine because
 * the URL parser omits it from `port`/`origin`.
 */
export function normalizeJobNimbusBaseUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("JOBNIMBUS_BASE_URL must be a valid URL");
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname !== OFFICIAL_JOBNIMBUS_HOST ||
    // Non-empty port means a non-default explicit port (e.g. :8443).
    parsed.port !== "" ||
    normalizedPath !== "/api1" ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error(
      "JOBNIMBUS_BASE_URL must be exactly https://app.jobnimbus.com/api1",
    );
  }

  return `https://${OFFICIAL_JOBNIMBUS_HOST}${normalizedPath}`;
}

/**
 * Reads the configuration. Demo mode (OPS_MCP_DEMO or `options.demo`) needs no
 * API key, refuses to start next to one and uses the `ops` profile unless
 * OPS_MCP_PROFILE says otherwise; nothing else changes.
 */
export function loadConfig(
  environment: EnvironmentVariables = processEnvironment(),
  options: { demo?: boolean } = {},
): AppConfig {
  const demo = parseDemoFlag(environment.OPS_MCP_DEMO) || options.demo === true;
  if (demo && environment.JOBNIMBUS_API_KEY?.trim()) {
    throw new Error("Demo mode refuses to start while JOBNIMBUS_API_KEY is set; unset it.");
  }
  const permissions: PermissionResolution = resolvePermissions(environment, demo ? "ops" : "readonly");
  return {
    jobNimbusApiKey: demo ? DEMO_API_KEY : requiredSecret(environment, "JOBNIMBUS_API_KEY"),
    jobNimbusBaseUrl: normalizeJobNimbusBaseUrl(
      environment.JOBNIMBUS_BASE_URL ?? DEFAULT_BASE_URL,
    ),
    requestTimeoutMs: boundedInteger(
      environment,
      "JOBNIMBUS_TIMEOUT_MS",
      10_000,
      1_000,
      60_000,
    ),
    maxResponseBytes: boundedInteger(
      environment,
      "JOBNIMBUS_MAX_RESPONSE_BYTES",
      262_144,
      16_384,
      2_097_152,
    ),
    maxPageSize: boundedInteger(
      environment,
      "JOBNIMBUS_MAX_PAGE_SIZE",
      100,
      1,
      500,
    ),
    permissionProfile: permissions.profile,
    allowedTools: permissions.allowedTools,
    allowlistOverride: permissions.allowlistOverride,
    buildCommit: parseBuildCommit(environment.BUILD_COMMIT),
    ...(demo ? { demo: true } : {}),
  };
}

export const JOBNIMBUS_DEFAULT_BASE_URL = DEFAULT_BASE_URL;
