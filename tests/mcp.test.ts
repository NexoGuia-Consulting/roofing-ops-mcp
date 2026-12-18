import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it } from "vitest";
import type { AppConfig } from "../src/config.js";
import { OPS_WRITE_TOOLS, READONLY_TOOLS } from "../src/mcp/permissions.js";
import { createServer } from "../src/server.js";

const baseConfig: AppConfig = {
  jobNimbusApiKey: "unit-test-key-that-must-not-be-returned",
  jobNimbusBaseUrl: "https://app.jobnimbus.com/api1",
  requestTimeoutMs: 1_000,
  maxResponseBytes: 16_384,
  maxPageSize: 100,
  permissionProfile: "readonly",
  allowedTools: [...READONLY_TOOLS],
  allowlistOverride: false,
};

describe("MCP contract", () => {
  const closeables: Array<{ close(): Promise<void> }> = [];

  afterEach(async () => {
    await Promise.all(closeables.splice(0).map((item) => item.close()));
  });

  it("advertises exactly the approved read-only tools by default", async () => {
    const fetchMock: typeof fetch = async () => {
      throw new Error("No upstream request expected");
    };
    const server = createServer(baseConfig, fetchMock);
    const client = new Client({
      name: "roofing-ops-mcp-test-client",
      version: "1.0.0",
    });
    closeables.push(client, server);

    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const result = await client.listTools();
    expect(result.tools.map((tool) => tool.name).sort()).toEqual(
      [...READONLY_TOOLS].sort(),
    );
    for (const tool of result.tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.destructiveHint).toBe(false);
    }
    expect(client.getInstructions()).toContain("Every exposed tool is read-only");
  });

  it("registers ops write tools when profile is ops", async () => {
    const opsConfig: AppConfig = {
      ...baseConfig,
      permissionProfile: "ops",
      allowedTools: [...READONLY_TOOLS, ...OPS_WRITE_TOOLS],
    };
    const server = createServer(opsConfig);
    const client = new Client({
      name: "roofing-ops-mcp-test-client",
      version: "1.0.0",
    });
    closeables.push(client, server);

    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const result = await client.listTools();
    const names = result.tools.map((tool) => tool.name).sort();
    expect(names).toEqual([...READONLY_TOOLS, ...OPS_WRITE_TOOLS].sort());
    expect(client.getInstructions()).toContain("Permission profile: ops");

    const createTask = result.tools.find(
      (tool) => tool.name === "jobnimbus_create_task",
    );
    expect(createTask?.annotations?.readOnlyHint).toBe(false);
    expect(createTask?.annotations?.destructiveHint).toBe(false);

    const updateTask = result.tools.find(
      (tool) => tool.name === "jobnimbus_update_task",
    );
    expect(updateTask?.annotations?.destructiveHint).toBe(true);
    expect(updateTask?.inputSchema).toBeDefined();
    const updateSchema = JSON.stringify(updateTask?.inputSchema);
    expect(updateSchema).not.toContain("is_active");

    const deactivate = result.tools.find(
      (tool) => tool.name === "jobnimbus_deactivate_task",
    );
    expect(deactivate?.annotations?.readOnlyHint).toBe(false);
    expect(deactivate?.annotations?.destructiveHint).toBe(true);
  });

  it("returns connection state without returning the API key", async () => {
    const server = createServer(baseConfig);
    const client = new Client({
      name: "roofing-ops-mcp-test-client",
      version: "1.0.0",
    });
    closeables.push(client, server);

    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const result = await client.callTool({
      name: "ops_connection_info",
      arguments: {},
    });
    const serialized = JSON.stringify(result);
    const resultRecord = result as {
      content?: Array<{ type?: unknown; text?: unknown }>;
    };
    const firstContent = resultRecord.content?.[0];
    expect(firstContent?.type).toBe("text");
    if (
      !firstContent ||
      firstContent.type !== "text" ||
      typeof firstContent.text !== "string"
    ) {
      throw new Error("Expected text content");
    }
    expect(JSON.parse(firstContent.text)).toMatchObject({
      mode: "read-only",
      credential_loaded: true,
      secrets_returned: false,
      permissions: {
        profile: "readonly",
        writes_enabled: false,
      },
    });
    expect(serialized).not.toContain(baseConfig.jobNimbusApiKey);
  });
});
