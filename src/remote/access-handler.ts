import {
  AuthorizationError,
  CimdFetchError,
  authorizationErrorRedirect,
  type ConsentDescription,
} from "@cloudflare/workers-oauth-provider";
import type { RemoteEnv, RemoteProps } from "./env.js";
import { discover, randomToken, s256, verifyIdToken } from "./oidc.js";
import { escape, page } from "./html.js";
import { handlePodiumRoute } from "./podium-routes.js";
import { REFUSED_HELP, isAllowedRedirect, redirectLabel, refusalLogLine, type RefusalStep } from "./redirect-allowlist.js";
import { parseRoles, roleFor } from "./roles.js";
import { COMPANY } from "../business/profile.js";

/**
 * Sign-in flow: MCP client -> /authorize (consent) -> Cloudflare Access (OIDC, PKCE)
 * -> /callback (verify ID token, check USER_ROLES) -> back to the MCP client.
 *
 * Every step that could send the browser back to the client first checks the client's redirect
 * against the allowlist (src/remote/redirect-allowlist.ts) and, if it is not on it,
 * shows a page instead: never a redirect, never a code. POST /register refuses such clients too
 * (src/remote/worker.ts); these checks also cover clients already stored in OAUTH_KV.
 *
 * An app may instead identify itself with a Client ID Metadata Document (CIMD): its
 * client_id is an https URL whose document the provider fetches and validates in
 * parseAuthRequest, describeConsent and completeAuthorization. The same checks apply to the
 * redirect its request uses (always one its document lists); the consent page shows the client_id
 * host as the verified identity; and a document that cannot be fetched or validated stops the
 * sign-in with a page (CimdFetchError). The provider may first use its last validated copy, at
 * most 24 hours old, while the document's host is down, only for the hosts of the accepted apps
 * (clientIdMetadataDocumentFallback in src/remote/worker.ts); it never falls back to the name.
 */

/** A page for a redirect that is not on the allowlist, or undefined when it is allowed. */
function refuseRedirect(env: RemoteEnv, redirectUri: string, step: RefusalStep): Response | undefined {
  if (isAllowedRedirect(redirectUri, env.EXTRA_REDIRECT_HOSTS)) return undefined;
  console.log(refusalLogLine(step, redirectUri));
  return page(
    "This app cannot sign in",
    `<p>This app asked to receive your ${escape(COMPANY.serverDisplayName)} access at <strong>${escape(redirectLabel(redirectUri))}</strong>, which is not one of the apps this server accepts. The sign-in was stopped and nothing was sent to it.</p>
<p>${escape(REFUSED_HELP)} Include the address above.</p>`,
    400,
  );
}

/** A page for an app whose metadata document could not be fetched or validated: the name alone is never trusted. */
function unverifiedAppPage(error: CimdFetchError): Response {
  return page(
    "This app could not be verified",
    `<p>The app's details could not be read from <strong>${escape(redirectLabel(error.metadataUrl))}</strong>, so the sign-in was stopped and nothing was sent to it.</p>
<p>Try again from your app. If it keeps happening, ask ${escape(COMPANY.adminContact)}.</p>`,
    400,
  );
}

function consentPage(details: ConsentDescription, handle: string, headers: Headers, formAction: string): Response {
  // A CIMD app is identified by the host of its client_id, whose document this server
  // read; its name, like a registered app's, is whatever the app chose. Both are escaped by page().
  const verified = details.clientDomain;
  const title = verified
    ? `Allow ${details.clientName} (${verified}) to use the ${COMPANY.serverDisplayName}?`
    : `Allow ${details.clientName} to use the ${COMPANY.serverDisplayName}?`;
  const origin = verified
    ? `Verified app address: <strong>${escape(verified)}</strong> (this server read the app's details from it).`
    : "This app registered itself; its name is not verified.";
  // Anyone can present a document's address and listen on a local port, so the address does not
  // prove which app on the computer is asking.
  const loopback = details.redirectIsLoopback
    ? `<p class="warn">Access will be sent to an app on your computer.${verified ? " The verified address does not prove which one: any app on your computer can present this address." : ""} Continue only if you just connected the MCP from it.</p>`
    : "";
  return page(
    title,
    `<p>${origin} Access will be sent to <strong>${escape(details.redirectHost)}</strong>.</p>${loopback}
<p>Next you will sign in with your work email. What you can do in JobNimbus depends on the permission your administrator assigned you.</p>
<form method="post"><input type="hidden" name="handle" value="${escape(handle)}">
<button class="primary" name="decision" value="approve">Allow</button><button name="decision" value="deny">Cancel</button></form>`,
    200,
    headers,
    formAction,
  );
}

/** The Allow/Cancel form redirects to Cloudflare Access or back to the app, so CSP form-action must allow both. */
function consentFormAction(env: RemoteEnv, redirectUri: string): string {
  const target = new URL(redirectUri);
  const app = target.protocol === "http:" || target.protocol === "https:" ? target.origin : target.protocol;
  return `'self' ${new URL(env.ACCESS_ISSUER).origin} ${app}`;
}

// ---------- Handler ----------

interface UpstreamData {
  verifier: string;
  nonce: string;
}

async function redirectToAccess(
  request: Request,
  env: RemoteEnv,
  approved: { request: import("@cloudflare/workers-oauth-provider").AuthRequest; headers: Headers },
): Promise<Response> {
  const oidc = await discover(env.ACCESS_ISSUER);
  const data: UpstreamData = { verifier: randomToken(), nonce: randomToken() };
  const { state, headers } = await env.OAUTH_PROVIDER.beginUpstream(approved.request, { data, headers: approved.headers });
  const url = new URL(oidc.authorization_endpoint);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: env.ACCESS_CLIENT_ID,
    redirect_uri: new URL("/callback", request.url).href,
    scope: "openid email profile",
    state,
    nonce: data.nonce,
    code_challenge: await s256(data.verifier),
    code_challenge_method: "S256",
  }).toString();
  headers.set("Location", url.href);
  return new Response(null, { status: 302, headers });
}

async function handle(request: Request, env: RemoteEnv): Promise<Response> {
  const url = new URL(request.url);
  // Podium company connection (admin only); handled before the MCP sign-in /callback.
  const podiumResponse = await handlePodiumRoute(request, env);
  if (podiumResponse) return podiumResponse;
  const oauth = env.OAUTH_PROVIDER;
  const remember = { secret: env.CONSENT_SECRET };

  if (url.pathname === "/authorize" && request.method === "GET") {
    const authRequest = await oauth.parseAuthRequest(request);
    // Before a remembered consent can skip the page and send the sign-in on.
    const refused = refuseRedirect(env, authRequest.redirectUri, "authorize");
    if (refused) return refused;
    // Read the client first: a failed lookup (CimdFetchError) starts nothing.
    const details = await oauth.describeConsent(authRequest);
    // A remembered approval skips the page only for a registered app. A CIMD app's client_id and
    // redirect are the same for every user and installation of that app, so an approval remembered
    // in this browser would also let through, without the page, a sign-in someone else started
    // for that app. (The Allow below still writes the approval cookie; for a CIMD app it is unused.)
    if (!details.clientDomain && (await oauth.isConsentRemembered(request, authRequest, remember))) {
      return redirectToAccess(request, env, { request: authRequest, headers: new Headers() });
    }
    const consent = await oauth.beginConsent(authRequest);
    return consentPage(details, consent.handle, consent.headers, consentFormAction(env, authRequest.redirectUri));
  }

  if (url.pathname === "/authorize" && request.method === "POST") {
    const form = await request.formData();
    const handleValue = String(form.get("handle") ?? "");
    if (form.get("decision") !== "approve") {
      const denied = await oauth.denyConsent(request, handleValue);
      const refused = refuseRedirect(env, denied.request.redirectUri, "consent");
      if (refused) return refused;
      denied.headers.set("Location", denied.redirectTo);
      return new Response(null, { status: 302, headers: denied.headers });
    }
    const approved = await oauth.approveConsent(request, handleValue, { remember });
    // The remembered-consent cookie in approved.headers is not sent with a refusal.
    const refused = refuseRedirect(env, approved.request.redirectUri, "consent");
    if (refused) return refused;
    return redirectToAccess(request, env, approved);
  }

  if (url.pathname === "/callback" && request.method === "GET") {
    const resumed = await oauth.finishUpstream<UpstreamData>(request);
    // The last step before a code is issued: the allowlist may have changed since the sign-in began.
    const refused = refuseRedirect(env, resumed.request.redirectUri, "callback");
    if (refused) return refused;
    const code = url.searchParams.get("code");
    if (url.searchParams.get("error") || !code) {
      resumed.headers.set("Location", authorizationErrorRedirect(resumed.request, "access_denied"));
      return new Response(null, { status: 302, headers: resumed.headers });
    }
    const oidc = await discover(env.ACCESS_ISSUER);
    const tokenResponse = await fetch(oidc.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: new URL("/callback", request.url).href,
        client_id: env.ACCESS_CLIENT_ID,
        client_secret: env.ACCESS_CLIENT_SECRET,
        code_verifier: resumed.data.verifier,
      }),
    });
    if (!tokenResponse.ok) {
      return page("Sign-in failed", "<p>Cloudflare Access rejected the sign-in. Try again from your app.</p>", 502);
    }
    const tokens = (await tokenResponse.json()) as { id_token?: string };
    if (!tokens.id_token) {
      return page("Sign-in failed", "<p>Cloudflare Access did not return an identity.</p>", 502);
    }
    const claims = await verifyIdToken(tokens.id_token, {
      issuer: oidc.issuer,
      audience: env.ACCESS_CLIENT_ID,
      nonce: resumed.data.nonce,
      jwksUri: oidc.jwks_uri,
    });
    const email = claims.email?.trim().toLowerCase();
    if (!email || !roleFor(parseRoles(env.USER_ROLES), email)) {
      return page(
        "Account without access",
        `<p>The account <strong>${escape(email ?? "unknown")}</strong> does not have access to the ${escape(COMPANY.serverDisplayName)}. Ask your administrator to add it.</p>`,
        403,
        resumed.headers,
      );
    }
    const props: RemoteProps = { email, name: claims.name ?? null };
    const { redirectTo } = await oauth.completeAuthorization({
      request: resumed.request,
      userId: encodeURIComponent(email),
      metadata: { label: email },
      scope: resumed.request.scope,
      props,
    });
    resumed.headers.set("Location", redirectTo);
    return new Response(null, { status: 302, headers: resumed.headers });
  }

  if (url.pathname === "/" && request.method === "GET") {
    return page(
      COMPANY.serverDisplayName,
      `<p>Private ${escape(COMPANY.serverDisplayName)} server for ${escape(COMPANY.name)}'s JobNimbus and Podium.</p><p>To connect it, add this URL as a connector in your AI tool:</p><p><code>${escape(new URL("/mcp", request.url).href)}</code></p>`,
    );
  }

  return new Response("Not found", { status: 404 });
}

export const accessHandler: ExportedHandler<RemoteEnv> = {
  async fetch(request, env) {
    try {
      return await handle(request, env);
    } catch (error) {
      if (error instanceof AuthorizationError && error.redirectTo) {
        // An error answer goes back to the client only on an allowed redirect (else this Worker
        // would forward browsers to any host a client registered).
        return refuseRedirect(env, error.redirectTo, "error_redirect") ?? Response.redirect(error.redirectTo, 302);
      }
      // An app's metadata document (CIMD) could not be fetched or validated: refused, never a fallback to its name.
      if (error instanceof CimdFetchError) return unverifiedAppPage(error);
      if (error instanceof AuthorizationError) {
        return page("Could not continue", `<p>${escape(error.description ?? "Invalid request.")}</p><p>Try again from your app.</p>`, 400);
      }
      console.error("auth flow error", error instanceof Error ? error.message : "unknown");
      return page("Error", "<p>Something went wrong while signing in. Please try again.</p>", 500);
    }
  },
};
