import type { McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import type { AppConfig } from "../src/config.js";
import type { JobNimbusClient } from "../src/jobnimbus/client.js";
import { FINANCE_READ_TOOLS, OPS_WRITE_TOOLS, PODIUM_READ_TOOLS, PODIUM_WRITE_TOOLS, READONLY_TOOLS } from "../src/mcp/permissions.js";
import { registerTools } from "../src/mcp/register-tools.js";
import type { PodiumClient } from "../src/podium/client.js";

const ALL_TOOLS = [...new Set([...READONLY_TOOLS, ...OPS_WRITE_TOOLS, ...FINANCE_READ_TOOLS, ...PODIUM_READ_TOOLS, ...PODIUM_WRITE_TOOLS])];
const FORBIDDEN = ["/api1", "GET request"];

/** Captures every registered tool's description without starting a server or calling any API. */
function registeredDescriptions(): Map<string, string> {
  const descriptions = new Map<string, string>();
  const server = {
    registerTool: (name: string, definition: { description?: string }) => {
      descriptions.set(name, definition.description ?? "");
    },
  } as unknown as McpServer;
  const config = {
    jobNimbusApiKey: "unit-test-key",
    jobNimbusBaseUrl: "https://app.jobnimbus.com/api1",
    requestTimeoutMs: 1_000,
    maxResponseBytes: 16_384,
    maxPageSize: 100,
    permissionProfile: "ops",
    allowedTools: ALL_TOOLS,
    allowlistOverride: true,
  } as AppConfig;
  const podium = { hasScope: () => true } as unknown as PodiumClient;
  registerTools(server, {} as JobNimbusClient, config, podium);
  return descriptions;
}

describe("tool descriptions", () => {
  const descriptions = registeredDescriptions();

  it("registers every JobNimbus and Podium tool", () => {
    expect([...descriptions.keys()].sort()).toEqual([...ALL_TOOLS].sort());
  });

  it.each([...descriptions.entries()])("%s is at most 1,024 characters and has no internal wording", (_name, description) => {
    expect(description.length).toBeGreaterThan(0);
    expect(description.length).toBeLessThanOrEqual(1_024);
    for (const phrase of FORBIDDEN) expect(description).not.toContain(phrase);
  });
});
