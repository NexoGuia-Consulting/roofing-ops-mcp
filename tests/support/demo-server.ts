import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { loadConfig } from "../../src/config.js";
import { createDemoBackend, type DemoBackend } from "../../src/demo/index.js";
import { createServer } from "../../src/server.js";
import { hasSpanish } from "./english.js";

/** Wednesday 2026-12-16, 10:30 in the office (America/New_York, EST). */
export const DEMO_START = Date.UTC(2026, 11, 16, 15, 30);

export type Json = Record<string, any>;

export interface DemoAnswer {
  isError: boolean;
  /** The text of the answer, and its JSON when it is JSON. */
  text: string;
  data: Json;
  content: Json[];
}

/** One demo server with its own account, and a client connected to it in memory. */
export interface DemoServer {
  backend: DemoBackend;
  client: Client;
  /** Calls a tool; fails when the answer is an error. Every text is checked to be plain English. */
  call(tool: string, args?: Json): Promise<Json>;
  /** Calls a tool and returns the whole answer, error or not. */
  ask(tool: string, args?: Json): Promise<DemoAnswer>;
  close(): Promise<void>;
}

/** Why a text is not plain English, or null. */
export function notPlainEnglish(text: string): string | null {
  const line = text.split("\n").find((part) => /[^\x20-\x7E\t\r]/.test(part) || hasSpanish(part));
  return line === undefined ? null : line.slice(0, 300);
}

/** Needs a fake Date: the demo account is dated from the moment this is called. */
export async function startDemo(environment: Record<string, string> = {}): Promise<DemoServer> {
  const config = loadConfig({ OPS_MCP_DEMO: "1", ...environment });
  const backend = createDemoBackend();
  const parts = backend.serverParts(config);
  const server = createServer(config, parts.fetchImplementation, parts.client, parts.podium);
  const client = new Client({ name: "demo-test", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);

  const ask = async (tool: string, args: Json = {}): Promise<DemoAnswer> => {
    const result = await client.callTool({ name: tool, arguments: args });
    const content = result.content as Json[];
    const text = content.filter((part) => part.type === "text").map((part) => part.text as string).join("\n");
    const bad = notPlainEnglish(text);
    if (bad !== null) throw new Error(`${tool} answered text that is not plain English: ${bad}`);
    let data: Json = {};
    try { data = JSON.parse(content.find((part) => part.type === "text")?.text ?? "{}"); } catch { /* a refusal in words */ }
    return { isError: result.isError === true, text, data, content };
  };
  return {
    backend,
    client,
    ask,
    async call(tool, args) {
      const answer = await ask(tool, args);
      if (answer.isError) throw new Error(`${tool} ${JSON.stringify(args)} failed: ${answer.text}`);
      return answer.data;
    },
    async close() {
      await client.close();
      await server.close();
    },
  };
}
