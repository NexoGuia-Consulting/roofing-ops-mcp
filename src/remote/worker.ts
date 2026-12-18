import { OAuthProvider, type OAuthProviderOptions } from "@cloudflare/workers-oauth-provider";
import { accessHandler } from "./access-handler.js";
import type { RemoteEnv, RemoteProps } from "./env.js";
import { handleMcpRequest } from "./mcp-handler.js";
import { keepsLastGoodCopy, registrationRefusal } from "./redirect-allowlist.js";
import { COMPANY } from "../business/profile.js";

/**
 * Remote entry point (Cloudflare Workers). The stdio entry point (src/index.ts)
 * serves local clients.
 */
const mcpApi: ExportedHandler<RemoteEnv> = {
  fetch(request, env, ctx) {
    const props = (ctx as ExecutionContext & { props?: RemoteProps }).props;
    return handleMcpRequest(request, env, props?.email, undefined, (promise) => ctx.waitUntil(promise));
  },
};

/** A sign-in is dropped after this long without use (no token refresh). */
export const REFRESH_TOKEN_IDLE_SECONDS = 30 * 24 * 3600;

function publicOrigin(env: RemoteEnv): string {
  const url = new URL(env.PUBLIC_URL);
  if (url.protocol !== "https:" && url.hostname !== "localhost") {
    throw new Error("PUBLIC_URL must be https.");
  }
  return url.origin;
}

let provider: OAuthProvider<RemoteEnv> | undefined;

/** OAuth settings for the Claude/ChatGPT connector sign-in (exported for tests). */
export function oauthOptions(env: RemoteEnv): OAuthProviderOptions<RemoteEnv> {
  return {
    apiRoute: "/mcp",
    apiHandler: mcpApi as never,
    defaultHandler: accessHandler as never,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/token",
    clientRegistrationEndpoint: "/register",
    // A client may register only redirect URIs on the allowlist
    // (src/remote/redirect-allowlist.ts). The provider calls this after parsing the request and
    // before storing the client, so a refused registration stores nothing; it answers the
    // RFC 7591 error invalid_redirect_uri. The sign-in handler checks again at /authorize and
    // /callback, which covers clients already stored in OAUTH_KV. The provider is built once
    // per isolate with that request's env; every request of a deployed version has the same
    // env (changing a secret such as EXTRA_REDIRECT_HOSTS creates a new version).
    clientRegistrationCallback: ({ clientMetadata }) => registrationRefusal(clientMetadata, env.EXTRA_REDIRECT_HOSTS),
    // Client ID Metadata Documents. An app whose client_id is an https URL with a path
    // (Claude, Claude Code and ChatGPT publish one) is identified by the document served at that
    // URL, so the consent page can show that host as verified instead of a self-chosen name. The
    // provider advertises it (client_id_metadata_document_supported) only with the
    // global_fetch_strictly_public compatibility flag of wrangler.jsonc. Dynamic registration above
    // stays on for apps that do not publish one. The redirect a CIMD app's request uses is checked
    // against the allowlist at every step of src/remote/access-handler.ts, like a registered app's;
    // a document that cannot be fetched or validated refuses the sign-in, never trusting the name.
    clientIdMetadataDocumentEnabled: true,
    // When a document's host is down (timeout, network error, HTTP 404, 408, 429 or 5xx), the
    // provider may use the last copy it validated, at most 24 hours old, so Claude and ChatGPT
    // connections keep renewing through an outage of their host. That copy is a KV write (at most
    // hourly per document), so it is kept only for documents on the hosts of the accepted apps
    // (keepsLastGoodCopy); any other document is used only while it can be fetched.
    clientIdMetadataDocumentFallback: { eligible: (clientId) => keepsLastGoodCopy(clientId, env.EXTRA_REDIRECT_HOSTS) },
    scopesSupported: ["mcp"],
    requiredScopes: ["mcp"],
    resourceMetadata: {
      resource: `${publicOrigin(env)}/mcp`,
      resource_name: `${COMPANY.serverDisplayName} (JobNimbus)`,
    },
    accessTokenTTL: 3600,
    // The sign-in lasts while it is used: each refresh pushes its expiry 30 days out, so a client
    // is signed out only after 30 days without use (a fixed 30-day limit would sign every client
    // out on the 30th day after sign-in). The profile is checked against USER_ROLES on every MCP
    // request, so removing someone from USER_ROLES still cuts access at once.
    refreshTokenTTL: REFRESH_TOKEN_IDLE_SECONDS,
    refreshTokenIdleTTL: REFRESH_TOKEN_IDLE_SECONDS,
  };
}

function getProvider(env: RemoteEnv): OAuthProvider<RemoteEnv> {
  provider ??= new OAuthProvider<RemoteEnv>(oauthOptions(env));
  return provider;
}

export default {
  fetch(request, env, ctx) {
    return getProvider(env).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<RemoteEnv>;
