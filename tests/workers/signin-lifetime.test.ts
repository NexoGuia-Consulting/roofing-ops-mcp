import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OAuthProvider, getOAuthApi } from "@cloudflare/workers-oauth-provider";
import { REFRESH_TOKEN_IDLE_SECONDS } from "../../src/remote/signin-lifetime.js";
import { oauthOptions } from "../../src/remote/worker.js";
import type { RemoteEnv } from "../../src/remote/env.js";

/** In-memory KV that honours `expiration` / `expirationTtl` against the (fake) clock. */
class MemoryKV {
  private data = new Map<string, { value: string; expiresAt?: number }>();
  async get(key: string, options?: string | { type?: string }) {
    const type = typeof options === "string" ? options : options?.type;
    const row = this.data.get(key);
    if (!row) return null;
    if (row.expiresAt !== undefined && row.expiresAt <= Date.now() / 1000) {
      this.data.delete(key);
      return null;
    }
    return type === "json" ? JSON.parse(row.value) : row.value;
  }
  async put(key: string, value: string, options?: { expiration?: number; expirationTtl?: number }) {
    const expiresAt = options?.expiration ?? (options?.expirationTtl ? Date.now() / 1000 + options.expirationTtl : undefined);
    this.data.set(key, { value, expiresAt });
  }
  async delete(key: string) {
    this.data.delete(key);
  }
  async list(options?: { prefix?: string }) {
    const keys = [...this.data.keys()].filter((k) => !options?.prefix || k.startsWith(options.prefix)).map((name) => ({ name }));
    return { keys, list_complete: true, cursor: "" };
  }
}

const DAY_MS = 24 * 3600 * 1000;
const REDIRECT = "https://client.example/callback";

async function signIn(env: RemoteEnv) {
  const helpers = getOAuthApi(oauthOptions(env), env);
  const client = await helpers.createClient({
    redirectUris: [REDIRECT],
    tokenEndpointAuthMethod: "client_secret_basic",
    grantTypes: ["authorization_code", "refresh_token"],
    responseTypes: ["code"],
  });
  const authorize = new URL("https://mcp.example/authorize");
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: client.clientId,
    redirect_uri: REDIRECT,
    scope: "mcp",
    state: "s",
  }).toString();
  const request = await helpers.parseAuthRequest(new Request(authorize));
  const { redirectTo } = await helpers.completeAuthorization({
    request,
    userId: "ops@summit-roofing.example",
    metadata: {},
    scope: ["mcp"],
    props: { email: "ops@summit-roofing.example" },
  });
  const code = new URL(redirectTo).searchParams.get("code");
  const basic = `Basic ${btoa(`${client.clientId}:${client.clientSecret}`)}`;
  return { code: code!, basic };
}

async function tokenRequest(provider: OAuthProvider<RemoteEnv>, env: RemoteEnv, basic: string, body: Record<string, string>) {
  const response = await provider.fetch(
    new Request("https://mcp.example/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: basic },
      body: new URLSearchParams(body).toString(),
    }),
    env,
    { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext,
  );
  return { status: response.status, json: (await response.json()) as Record<string, string> };
}

describe("connector sign-in lifetime", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-02T21:00:00Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("is 30 days without use", () => {
    expect(REFRESH_TOKEN_IDLE_SECONDS).toBe(30 * 24 * 3600);
  });

  it("stays signed in past 30 days while the client keeps refreshing, and expires after 30 idle days", async () => {
    const env = { OAUTH_KV: new MemoryKV(), PUBLIC_URL: "https://mcp.example", USER_ROLES: "{}" } as unknown as RemoteEnv;
    const provider = new OAuthProvider<RemoteEnv>(oauthOptions(env));
    const { code, basic } = await signIn(env);

    let tokens = await tokenRequest(provider, env, basic, { grant_type: "authorization_code", code, redirect_uri: REDIRECT });
    expect(tokens.status).toBe(200);

    // Used every 20 days for 60 days: a fixed 30-day limit would have failed on day 40.
    for (let day = 20; day <= 60; day += 20) {
      vi.setSystemTime(new Date(Date.parse("2026-11-02T21:00:00Z") + day * DAY_MS));
      tokens = await tokenRequest(provider, env, basic, { grant_type: "refresh_token", refresh_token: tokens.json.refresh_token ?? "" });
      expect(tokens.status, `refresh on day ${day}`).toBe(200);
      expect(tokens.json.access_token).toBeTruthy();
    }

    // Then 31 days without use: the sign-in has expired.
    vi.setSystemTime(new Date(Date.now() + 31 * DAY_MS));
    const idle = await tokenRequest(provider, env, basic, { grant_type: "refresh_token", refresh_token: tokens.json.refresh_token ?? "" });
    expect(idle.status).toBe(400);
    expect(idle.json.error).toBe("invalid_grant");
  });
});
