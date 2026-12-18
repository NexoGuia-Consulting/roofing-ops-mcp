/** Cloudflare Access (OIDC) discovery, PKCE helpers and ID token verification. No Workers-only imports. */

// ---------- OIDC discovery and ID token verification ----------

interface OidcConfig {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
}

let discoveryCache: { issuer: string; config: OidcConfig; at: number } | undefined;
let jwksCache: { uri: string; keys: (JsonWebKey & { kid?: string })[]; at: number } | undefined;
const CACHE_MS = 10 * 60 * 1000;

export async function discover(issuer: string): Promise<OidcConfig> {
  const normalized = issuer.replace(/\/+$/, "");
  if (discoveryCache && discoveryCache.issuer === normalized && Date.now() - discoveryCache.at < CACHE_MS) {
    return discoveryCache.config;
  }
  if (!normalized.startsWith("https://")) throw new Error("ACCESS_ISSUER must be an https URL.");
  const response = await fetch(`${normalized}/.well-known/openid-configuration`);
  if (!response.ok) throw new Error("Could not load the Access OIDC configuration.");
  const config = (await response.json()) as OidcConfig;
  if (config.issuer?.replace(/\/+$/, "") !== normalized) throw new Error("Access OIDC issuer mismatch.");
  for (const url of [config.authorization_endpoint, config.token_endpoint, config.jwks_uri]) {
    if (typeof url !== "string" || !url.startsWith("https://")) throw new Error("Access OIDC configuration is invalid.");
  }
  discoveryCache = { issuer: normalized, config, at: Date.now() };
  return config;
}

async function signingKey(jwksUri: string, kid: string): Promise<CryptoKey> {
  const load = async (force: boolean) => {
    if (!force && jwksCache && jwksCache.uri === jwksUri && Date.now() - jwksCache.at < CACHE_MS) return jwksCache.keys;
    const response = await fetch(jwksUri);
    if (!response.ok) throw new Error("Could not load Access signing keys.");
    const body = (await response.json()) as { keys?: (JsonWebKey & { kid?: string })[] };
    jwksCache = { uri: jwksUri, keys: body.keys ?? [], at: Date.now() };
    return jwksCache.keys;
  };
  // Refetch once when the key is unknown (Access rotates keys).
  const jwk = (await load(false)).find((key) => key.kid === kid) ?? (await load(true)).find((key) => key.kid === kid);
  if (!jwk) throw new Error("Unknown Access signing key.");
  return crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
}

function base64UrlDecode(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

interface IdTokenClaims {
  iss: string;
  aud: string | string[];
  exp: number;
  iat?: number;
  nonce?: string;
  email?: string;
  name?: string;
  sub: string;
}

export async function verifyIdToken(
  token: string,
  expected: { issuer: string; audience: string; nonce: string; jwksUri: string },
  keyFor: (jwksUri: string, kid: string) => Promise<CryptoKey> = signingKey,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<IdTokenClaims> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("Malformed ID token.");
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  const decoder = new TextDecoder();
  const header = JSON.parse(decoder.decode(base64UrlDecode(headerPart))) as { alg?: string; kid?: string };
  if (header.alg !== "RS256" || !header.kid) throw new Error("Unsupported ID token algorithm.");
  const key = await keyFor(expected.jwksUri, header.kid);
  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    base64UrlDecode(signaturePart),
    new TextEncoder().encode(`${headerPart}.${payloadPart}`),
  );
  if (!valid) throw new Error("Invalid ID token signature.");
  const claims = JSON.parse(decoder.decode(base64UrlDecode(payloadPart))) as IdTokenClaims;
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss?.replace(/\/+$/, "") !== expected.issuer.replace(/\/+$/, "")) throw new Error("ID token issuer mismatch.");
  if (!audiences.includes(expected.audience)) throw new Error("ID token audience mismatch.");
  if (typeof claims.exp !== "number" || claims.exp < nowSeconds - 60) throw new Error("ID token expired.");
  if (typeof claims.iat === "number" && claims.iat > nowSeconds + 300) throw new Error("ID token issued in the future.");
  if (claims.nonce !== expected.nonce) throw new Error("ID token nonce mismatch.");
  return claims;
}

export function randomToken(): string {
  return base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)));
}

export async function s256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64UrlEncode(new Uint8Array(digest));
}

