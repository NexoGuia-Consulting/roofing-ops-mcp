import type { ServerContext } from "@modelcontextprotocol/server";
import { getUiCapability, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";

/**
 * Whether the app that sent this request says it shows cards (MCP Apps with
 * HTML). Read from the request's own capabilities, never from the client's
 * name: Claude desktop and Claude Code in the terminal give the same one. A
 * 2025-era request carries no capabilities (the client sent them in
 * `initialize`, which this stateless server does not remember), so it counts
 * as an app without cards, and so does one that declares the extension without
 * the HTML type.
 */
export function clientShowsCards(ctx: ServerContext | undefined): boolean {
  const envelope = ctx?.mcpReq.envelope as Record<string, unknown> | undefined;
  const capabilities = envelope?.["io.modelcontextprotocol/clientCapabilities"] as Parameters<typeof getUiCapability>[0];
  const types = capabilities ? getUiCapability(capabilities)?.mimeTypes : undefined;
  return Array.isArray(types) && types.includes(RESOURCE_MIME_TYPE);
}
