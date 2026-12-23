import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { createDemoBackend, enterDemoMode } from "../src/demo/index.js";
import { createDemoPodiumClient } from "../src/demo/podium-wiring.js";
import { JobNimbusClient } from "../src/jobnimbus/client.js";
import { createServer } from "../src/server.js";
import { DEMO_START } from "./support/demo-server.js";

type Schema = Record<string, unknown>;

function objectSchemas(schema: unknown, path: string, found: Array<{ path: string; schema: Schema }>): void {
  if (schema === null || typeof schema !== "object") return;
  if (Array.isArray(schema)) {
    schema.forEach((item, index) => objectSchemas(item, `${path}[${index}]`, found));
    return;
  }
  const node = schema as Schema;
  if (node.properties && typeof node.properties === "object" && !Array.isArray(node.properties)) {
    found.push({ path, schema: node });
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "properties" && value && typeof value === "object" && !Array.isArray(value)) {
      for (const [name, child] of Object.entries(value as Schema)) objectSchemas(child, `${path}.properties.${name}`, found);
    } else if (["items", "additionalProperties", "anyOf", "oneOf", "allOf", "prefixItems", "not"].includes(key)) {
      objectSchemas(value, `${path}.${key}`, found);
    }
  }
}

describe("unknown arguments are rejected on every tool", () => {
  let leave: () => void;
  const closeables: Array<{ close(): Promise<void> }> = [];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: DEMO_START });
    leave = enterDemoMode();
  });

  afterEach(async () => {
    await Promise.all(closeables.splice(0).map((item) => item.close()));
    leave();
    vi.useRealTimers();
  });

  async function startCounted() {
    const config = loadConfig({ OPS_MCP_DEMO: "1" });
    const backend = createDemoBackend();
    const parts = backend.serverParts(config);
    let fetches = 0;
    const fetchImplementation: typeof fetch = async (input, init) => {
      fetches += 1;
      return parts.fetchImplementation(input, init);
    };
    const clientJn = new JobNimbusClient(config, fetchImplementation);
    const podium = createDemoPodiumClient(fetchImplementation, config.requestTimeoutMs);
    const server = createServer(config, fetchImplementation, clientJn, podium);
    const client = new Client({ name: "strict-inputs-test", version: "1.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    const session = {
      client,
      fetches: () => fetches,
      reset() { fetches = 0; },
      async close() {
        await client.close();
        await server.close();
      },
    };
    closeables.push(session);
    return session;
  }

  it("publishes additionalProperties: false on every object schema with declared properties", async () => {
    const session = await startCounted();
    const { tools } = await session.client.listTools();
    expect(tools.length).toBe(52);
    const missing: string[] = [];
    for (const tool of tools) {
      const found: Array<{ path: string; schema: Schema }> = [];
      objectSchemas(tool.inputSchema, tool.name, found);
      expect(found.length, `${tool.name} has no object schema with properties`).toBeGreaterThan(0);
      for (const entry of found) {
        if (entry.schema.additionalProperties !== false) missing.push(entry.path);
      }
    }
    expect(missing).toEqual([]);
  });

  it("refuses an extra field before any provider request, and still accepts the same calls without it", async () => {
    const session = await startCounted();
    const extra = { extra_label: "Summit" };

    const refused: Array<{ name: string; args: Record<string, unknown> }> = [
      { name: "podium_list_locations", args: { ...extra } },
      { name: "podium_get_contact", args: { identifier: "+15555550110", ...extra } },
      { name: "podium_send_message", args: { to: "+15555550110", channel_type: "phone", body: "The crew can start Monday.", ...extra } },
      { name: "podium_update_contact", args: { identifier: "+15555550110", address: { city: "Maple Hollow" }, ...extra } },
      { name: "podium_update_contact", args: { identifier: "+15555550110", address: { city: "Maple Hollow", ...extra } } },
      { name: "jobnimbus_get_job", args: { jnid: "job-hartley-birch", ...extra } },
      { name: "jobnimbus_create_task", args: { title: "Call Ellen Hartley", date_start: "2026-12-18", record_type_name: "Task", ...extra } },
      { name: "ops_connection_info", args: { ...extra } },
      { name: "ops_reference", args: { ...extra } },
    ];

    for (const call of refused) {
      session.reset();
      const result = await session.client.callTool({ name: call.name, arguments: call.args });
      expect(result.isError, `${call.name} accepted an extra field`).toBe(true);
      expect(session.fetches(), `${call.name} reached a provider with an extra field`).toBe(0);
    }

    const accepted: Array<{ name: string; args: Record<string, unknown> }> = [
      { name: "podium_list_locations", args: {} },
      { name: "podium_get_contact", args: { identifier: "+15555550110" } },
      { name: "podium_send_message", args: { to: "+15555550110", channel_type: "phone", body: "The crew can start Monday." } },
      { name: "podium_update_contact", args: { identifier: "+15555550110", address: { city: "Maple Hollow" } } },
      { name: "jobnimbus_get_job", args: { jnid: "job-hartley-birch" } },
      { name: "jobnimbus_create_task", args: { title: "Call Ellen Hartley", date_start: "2026-12-18", record_type_name: "Task" } },
      { name: "ops_connection_info", args: {} },
      { name: "ops_reference", args: {} },
    ];

    for (const call of accepted) {
      session.reset();
      const result = await session.client.callTool({ name: call.name, arguments: call.args });
      expect(result.isError, `${call.name} failed without an extra field: ${JSON.stringify(result)}`).not.toBe(true);
    }

    session.reset();
    const empty = await session.client.callTool({ name: "ops_connection_info", arguments: {} });
    expect(empty.isError).not.toBe(true);
  });
});
