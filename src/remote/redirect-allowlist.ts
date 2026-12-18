import type { ClientRegistrationCallbackResult } from "@cloudflare/workers-oauth-provider";
import { COMPANY } from "../business/profile.js";

/**
 * Which redirect URIs may receive a sign-in code (protection against consent phishing).
 * Without this, anyone could register a client whose redirect points at their own host, send a
 * coworker the sign-in link, and receive that coworker's token once they click Allow.
 *
 * Checked at POST /register (src/remote/worker.ts, before the provider stores the client) and at
 * every step of the sign-in that could send the browser back to the client
 * (src/remote/access-handler.ts: /authorize GET and POST, /callback, and error redirects), which
 * also covers clients already stored in OAUTH_KV.
 *
 * The built-in hosts are those of the MCP clients this server is meant for (claude.ai,
 * chatgpt.com and loopback addresses; no custom scheme), plus claude.com, which Anthropic said
 * its callback may move to, and the loopback spellings Claude Code and other local tools use.
 * More HTTPS hosts can be added without a code change with the EXTRA_REDIRECT_HOSTS setting
 * (docs/REMOTE_DEPLOY.md).
 */

/** HTTPS hosts, matched exactly (no subdomain, default port only). */
export const ALLOWED_HTTPS_HOSTS: readonly string[] = ["claude.ai", "claude.com", "chatgpt.com"];

/** Loopback hosts for apps on the coworker's own computer: plain http, any port. */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** A plain host name: labels of letters, digits and inner hyphens, at least one dot. */
const HOST_NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** What a refused person should do, shown on the page and in the /register error. */
export const REFUSED_HELP = `If you use this app for ${COMPANY.name} work, ask ${COMPANY.adminContact} to add it.`;

/**
 * The extra HTTPS hosts of EXTRA_REDIRECT_HOSTS: separated by commas or white space,
 * lower-cased. An entry that is not a plain host name (a scheme, path, port, wildcard,
 * userinfo or a name without a dot) is ignored, so a typo allows fewer hosts, never more.
 */
export function extraRedirectHosts(value: string | undefined): Set<string> {
  const hosts = new Set<string>();
  for (const entry of (value ?? "").split(/[\s,]+/)) {
    const host = entry.trim().toLowerCase();
    if (HOST_NAME.test(host)) hosts.add(host);
  }
  return hosts;
}

function parse(uri: unknown): URL | undefined {
  if (typeof uri !== "string" || uri === "") return undefined;
  try {
    return new URL(uri);
  } catch {
    return undefined;
  }
}

/**
 * Whether a sign-in code may be sent to this redirect URI. The URI is parsed as the browser
 * will follow it (the WHATWG URL parser lower-cases the host), then: no userinfo; https to an
 * exact allowed host on the default port; or http to a loopback host on any port. Anything
 * else is refused: other hosts, plain http to a remote host, custom schemes.
 */
export function isAllowedRedirect(uri: string, extraHosts?: string): boolean {
  const url = parse(uri);
  if (!url || url.username !== "" || url.password !== "") return false;
  if (url.protocol === "http:") return LOOPBACK_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" || url.port !== "") return false;
  return ALLOWED_HTTPS_HOSTS.includes(url.hostname) || extraRedirectHosts(extraHosts).has(url.hostname);
}

/**
 * Whether the OAuth library may keep a last-good copy of this Client ID Metadata Document in
 * OAUTH_KV (clientIdMetadataDocumentFallback in src/remote/worker.ts): only for a
 * document on an HTTPS host of the accepted apps (the built-in hosts above, plus
 * EXTRA_REDIRECT_HOSTS), exact host and default port, as for a redirect. A document on any other
 * host still works while it can be fetched, but writes nothing to KV, so a stranger cannot spend
 * the Workers Free plan's daily KV writes by sending sign-in links for made-up document addresses;
 * and its sign-in is refused whenever its host cannot be reached.
 */
export function keepsLastGoodCopy(clientId: string, extraHosts?: string): boolean {
  return parse(clientId)?.protocol === "https:" && isAllowedRedirect(clientId, extraHosts);
}

/** The scheme and host of a redirect URI (with a non-default port), safe to show: never userinfo, path or query. */
export function redirectLabel(uri: string): string {
  const url = parse(uri);
  if (!url) return "an address that cannot be read";
  if (!url.host) return url.protocol;
  return `${url.protocol}//${url.host}`;
}

/** Where a redirect was refused. */
export type RefusalStep = "register" | "authorize" | "consent" | "callback" | "error_redirect";

/**
 * One log line per refusal (Workers Observability, search `redirect_refused`): never userinfo,
 * path or query. `redirect` lists each refused scheme and host once, separated by ", ".
 */
export interface RefusalLogLine {
  event: "redirect_refused";
  step: RefusalStep;
  redirect: string;
}

/** Each address's label once, in the order given. */
function labels(uris: readonly string[]): string {
  return [...new Set(uris.map(redirectLabel))].join(", ");
}

export function refusalLogLine(step: RefusalStep, ...uris: string[]): RefusalLogLine {
  return { event: "redirect_refused", step, redirect: labels(uris) };
}

/**
 * The /register check, for the provider's clientRegistrationCallback (it runs after the provider
 * has parsed the request and before it stores the client). Every listed redirect URI must be
 * allowed; otherwise the registration is refused with the RFC 7591 error invalid_redirect_uri.
 */
export function registrationRefusal(
  clientMetadata: Record<string, unknown>,
  extraHosts?: string,
): ClientRegistrationCallbackResult | undefined {
  const uris = clientMetadata.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || !uris.every((uri) => typeof uri === "string")) {
    return { code: "invalid_redirect_uri", description: "redirect_uris must be a list of addresses.", status: 400 };
  }
  // Every refused address is named (each host once), so one EXTRA_REDIRECT_HOSTS change can add them all.
  const refused = (uris as string[]).filter((uri) => !isAllowedRedirect(uri, extraHosts));
  if (refused.length === 0) return undefined;
  console.log(refusalLogLine("register", ...refused));
  return {
    code: "invalid_redirect_uri",
    description: `This server does not send sign-ins to ${labels(refused)}. ${REFUSED_HELP}`,
    status: 400,
  };
}
