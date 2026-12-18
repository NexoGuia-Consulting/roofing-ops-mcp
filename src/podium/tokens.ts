import { PodiumApiError, PodiumNotConnectedError, podiumDiagnostic } from "./errors.js";
import { countUpstreamRequest } from "../request-count.js";

/**
 * Company-wide Podium OAuth connection.
 *
 * Stored in the Worker's OAUTH_KV namespace under the `podium:` prefix
 * (workers-oauth-provider only uses its own grant:/token:/client: prefixes), so it
 * needs no binding of its own. The value is AES-GCM encrypted with PODIUM_TOKEN_KEY;
 * someone with KV read access but not the secret cannot use the tokens.
 */

/** The subset of Workers KV this module needs (lets Node tests pass an in-memory map). */
export interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

export const PODIUM_CONNECTION_KEY = "podium:connection";
export const PODIUM_OAUTH_BASE = "https://api.podium.com/oauth";
/** Podium documents a 10 hour access token; used when the token response has no expires_in. */
const DEFAULT_ACCESS_TTL_SECONDS = 10 * 3600;
/** Refresh this long before expiry. */
export const REFRESH_MARGIN_MS = 5 * 60 * 1000;
/** After Podium refuses a refresh, wait this long and read the store once more (another isolate may be saving). */
export const REFRESH_RACE_RECHECK_MS = 300;

export interface StoredConnection {
  access_token: string;
  refresh_token: string;
  /** Epoch milliseconds. */
  expires_at: number;
  connected_by: string;
  connected_at: string;
  refreshed_at?: string;
}

export interface PodiumOAuthSettings {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  timeoutMs: number;
}

// ---------- encryption ----------

const encoder = new TextEncoder();

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

async function aesKey(secret: string): Promise<CryptoKey> {
  if (!secret || secret.trim().length < 32) throw new Error("PODIUM_TOKEN_KEY must be at least 32 characters.");
  // SHA-256 of the secret gives a 256-bit key whatever format the secret is in (base64, hex, text).
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(secret.trim()));
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function encryptJson(secret: string, value: unknown): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(secret), encoder.encode(JSON.stringify(value)));
  return JSON.stringify({ v: 1, iv: toBase64(iv), ct: toBase64(new Uint8Array(cipher)) });
}

export async function decryptJson<T>(secret: string, stored: string): Promise<T> {
  const parsed = JSON.parse(stored) as { v?: number; iv?: string; ct?: string };
  if (parsed.v !== 1 || typeof parsed.iv !== "string" || typeof parsed.ct !== "string") throw new Error("Unknown Podium token format.");
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(parsed.iv) }, await aesKey(secret), fromBase64(parsed.ct));
  return JSON.parse(new TextDecoder().decode(plain)) as T;
}

// ---------- store ----------

export class PodiumTokenStore {
  constructor(
    private readonly kv: KvLike,
    private readonly secret: string,
  ) {}

  async load(): Promise<StoredConnection | null> {
    const raw = await this.kv.get(PODIUM_CONNECTION_KEY);
    if (!raw) return null;
    try {
      const value = await decryptJson<StoredConnection>(this.secret, raw);
      if (typeof value.access_token !== "string" || typeof value.refresh_token !== "string") throw new Error("bad");
      return value;
    } catch {
      throw new PodiumNotConnectedError(
        "The stored Podium connection cannot be read (PODIUM_TOKEN_KEY may have changed). A Podium admin must reconnect at /podium/connect.",
      );
    }
  }

  async save(connection: StoredConnection): Promise<void> {
    await this.kv.put(PODIUM_CONNECTION_KEY, await encryptJson(this.secret, connection));
  }

  async clear(): Promise<void> {
    await this.kv.delete(PODIUM_CONNECTION_KEY);
  }
}

// ---------- token endpoint ----------

export interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
}

/** POST https://api.podium.com/oauth/token with a JSON body, as Podium documents. */
export async function requestToken(
  settings: PodiumOAuthSettings,
  body: Record<string, string>,
  fetchImplementation: typeof fetch,
): Promise<TokenResponse> {
  let response: Response;
  try {
    countUpstreamRequest();
    response = await fetchImplementation(`${PODIUM_OAUTH_BASE}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ client_id: settings.clientId, client_secret: settings.clientSecret, ...body }),
      redirect: "manual",
      signal: AbortSignal.timeout(settings.timeoutMs),
    });
  } catch {
    throw new PodiumApiError("Could not reach the Podium token endpoint.");
  }
  const text = await response.text().catch(() => "");
  if (!response.ok) {
    throw new PodiumApiError(
      `Podium token request failed (HTTP ${response.status}).`,
      response.status,
      podiumDiagnostic(text, [settings.clientSecret, body.refresh_token ?? "", body.code ?? ""]),
    );
  }
  let parsed: Partial<TokenResponse>;
  try {
    parsed = JSON.parse(text) as Partial<TokenResponse>;
  } catch {
    throw new PodiumApiError("Podium token response was not JSON.");
  }
  if (typeof parsed.access_token !== "string" || parsed.access_token === "") {
    throw new PodiumApiError("Podium token response had no access token.");
  }
  return {
    access_token: parsed.access_token,
    refresh_token: typeof parsed.refresh_token === "string" && parsed.refresh_token ? parsed.refresh_token : undefined,
    expires_in: typeof parsed.expires_in === "number" && parsed.expires_in > 0 ? parsed.expires_in : undefined,
  };
}

export function expiryFrom(tokens: TokenResponse, nowMs: number): number {
  return nowMs + (tokens.expires_in ?? DEFAULT_ACCESS_TTL_SECONDS) * 1000;
}

/**
 * Hands out a valid access token, refreshing it when it is about to expire.
 * Refreshes are de-duplicated per manager (the Worker builds one per MCP
 * request). If a refresh fails we re-read KV: another request or isolate may
 * already have rotated the token. When Podium refuses the refresh (HTTP 400 or
 * 401) we wait briefly and read KV once more before asking for a reconnect,
 * because the other request may still be saving its new token.
 */
export class PodiumTokenManager {
  private refreshing: Promise<StoredConnection> | undefined;

  constructor(
    private readonly store: PodiumTokenStore,
    private readonly settings: PodiumOAuthSettings,
    private readonly fetchImplementation: typeof fetch,
    private readonly now: () => number = () => Date.now(),
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {}

  async accessToken(forceRefresh = false): Promise<string> {
    const current = await this.store.load();
    if (!current) throw new PodiumNotConnectedError();
    if (!forceRefresh && current.expires_at - this.now() > REFRESH_MARGIN_MS) return current.access_token;
    this.refreshing ??= this.refresh(current).finally(() => {
      this.refreshing = undefined;
    });
    return (await this.refreshing).access_token;
  }

  private async refresh(current: StoredConnection): Promise<StoredConnection> {
    try {
      const tokens = await requestToken(
        this.settings,
        { grant_type: "refresh_token", refresh_token: current.refresh_token },
        this.fetchImplementation,
      );
      const next: StoredConnection = {
        ...current,
        access_token: tokens.access_token,
        // Podium does not document rotation: always keep the newest refresh token it returns.
        refresh_token: tokens.refresh_token ?? current.refresh_token,
        expires_at: expiryFrom(tokens, this.now()),
        refreshed_at: new Date(this.now()).toISOString(),
      };
      await this.store.save(next);
      return next;
    } catch (error) {
      const latest = await this.rotatedElsewhere(current);
      if (latest) return latest;
      if (error instanceof PodiumApiError && (error.status === 400 || error.status === 401)) {
        // The refresh token may have been rotated by a request whose save has not landed yet.
        await this.sleep(REFRESH_RACE_RECHECK_MS);
        const later = await this.rotatedElsewhere(current);
        if (later) return later;
        throw new PodiumNotConnectedError(
          "Podium refused to renew the connection. A Podium admin must reconnect at /podium/connect.",
        );
      }
      throw error;
    }
  }

  /** The stored connection when another request saved a different refresh token that has not expired. */
  private async rotatedElsewhere(current: StoredConnection): Promise<StoredConnection | null> {
    const latest = await this.store.load().catch(() => null);
    if (latest && latest.refresh_token !== current.refresh_token && latest.expires_at - this.now() > 0) return latest;
    return null;
  }
}
