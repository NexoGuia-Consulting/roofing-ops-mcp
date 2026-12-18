import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { SEND_CARD_HTML } from "./send-card-view.js";

/**
 * The confirm card of podium_preview_message: the person reads
 * the recipient and the exact text, and presses Send. The card's HTML is in
 * send-card-view.ts; the tools are in src/podium/tools.ts.
 */
export const SEND_CARD_URI = "ui://roofing-ops/podium-send-card.html";

/** Claude's sandbox host for this server's cards: a hash of the exact connector URL (per Claude's MCP Apps docs). */
async function claudeSandboxDomain(connectorUrl: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(connectorUrl)));
  return `${[...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 32)}.claudemcpcontent.com`;
}

/** `connectorUrl`: the address the app connected to, exactly as it called it; without it the card names no sandbox domain. */
export function registerSendCard(server: McpServer, connectorUrl: string | undefined): void {
  registerAppResource(server, "Podium message card", SEND_CARD_URI, { description: "Shows a Podium text or email before it is sent, with Send and Cancel." }, async () => ({
    contents: [{
      uri: SEND_CARD_URI,
      mimeType: RESOURCE_MIME_TYPE,
      text: SEND_CARD_HTML,
      // Hosts read these from the resource's content. No external origin: the card is one file.
      _meta: {
        ui: {
          ...(connectorUrl ? { domain: await claudeSandboxDomain(connectorUrl) } : {}),
          csp: { connectDomains: [], resourceDomains: [] },
          prefersBorder: true,
        },
      },
    }],
  }));
}
