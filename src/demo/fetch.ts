/**
 * The demo's only way out of the process, which never reaches the network.
 *
 * `createDemoFetch` answers the exact addresses the real JobNimbus and Podium
 * clients call, each with an in-memory handler, and refuses everything else
 * with DemoNetworkRefused (the clients report that as an unreachable server).
 * It keeps no reference to the global fetch, so it cannot delegate to it.
 * `installNetworkTrap` replaces the global fetch with one that always fails,
 * for any code path that would use the default fetch.
 *
 * This module uses only web-standard APIs: the Worker typecheck includes it.
 */

/** A request the demo refused: the demo answers only its own fake APIs. */
export class DemoNetworkRefused extends Error {
  constructor(target: string) {
    super(`Demo mode never uses the network; refused ${target}.`);
    this.name = "DemoNetworkRefused";
  }
}

/** What a handler gets besides the URL: the method in upper case, the headers and the body as text. */
export interface DemoRequestInit {
  method: string;
  headers: Headers;
  body: string | undefined;
}

export type DemoHandler = (url: URL, init: DemoRequestInit) => Promise<Response>;

export interface DemoRoutes {
  /** https://app.jobnimbus.com/api1/... */
  jobnimbus: DemoHandler;
  /** https://files.jobnimbus.com/demo/... (the signed link a file download is redirected to) */
  files: DemoHandler;
  /** https://api.podium.com/v4/... */
  podium?: DemoHandler;
}

/** The address without its query string or credentials, for error texts. */
function describe(input: unknown): string {
  try {
    const url = new URL(input instanceof Request ? input.url : input instanceof URL ? input.href : String(input));
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    return "an invalid address";
  }
}

/** Which handler answers this address, or null when the demo refuses it. */
function routeOf(url: URL): keyof DemoRoutes | null {
  if (url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "") return null;
  if (url.hostname === "app.jobnimbus.com" && url.pathname.startsWith("/api1/")) return "jobnimbus";
  if (url.hostname === "files.jobnimbus.com" && url.pathname.startsWith("/demo/")) return "files";
  if (url.hostname === "api.podium.com" && url.pathname.startsWith("/v4/")) return "podium";
  return null;
}

async function bodyText(body: unknown): Promise<string | undefined> {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return body;
  return new Response(body as BodyInit).text();
}

/** A fetch that answers the demo's fake APIs and refuses every other address. */
export function createDemoFetch(routes: DemoRoutes): typeof fetch {
  const demoFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    let url: URL;
    try {
      url = new URL(input instanceof Request ? input.url : input instanceof URL ? input.href : String(input));
    } catch {
      throw new DemoNetworkRefused(describe(input));
    }
    const route = routeOf(url);
    const handler = route === null ? undefined : routes[route];
    if (!handler) throw new DemoNetworkRefused(describe(url));
    const request = input instanceof Request ? input : undefined;
    const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers ?? request?.headers);
    const body = init?.body !== undefined ? await bodyText(init.body) : request && request.body !== null ? await request.text() : undefined;
    return handler(url, { method, headers, body });
  };
  return demoFetch as typeof fetch;
}

/**
 * Replaces `target.fetch` (the global fetch by default) with a function that
 * always fails with DemoNetworkRefused. Returns a function that puts the
 * original back, for tests; the demo server never calls it.
 */
export function installNetworkTrap(target: { fetch: typeof fetch } = globalThis): () => void {
  const original = target.fetch;
  const trap = (async (input: RequestInfo | URL) => {
    throw new DemoNetworkRefused(describe(input));
  }) as typeof fetch;
  target.fetch = trap;
  return () => {
    if (target.fetch === trap) target.fetch = original;
  };
}
