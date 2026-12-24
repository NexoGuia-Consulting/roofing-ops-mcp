import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig, type AppConfig } from "../src/config.js";
import { enterDemoMode } from "../src/demo/index.js";
import { JobNimbusClient } from "../src/jobnimbus/client.js";
import {
  FINANCE_READ_TOOLS,
  OPS_WRITE_TOOLS,
  PODIUM_READ_TOOLS,
  PODIUM_WRITE_TOOLS,
  READONLY_TOOLS,
  TOOL_NAME_IN_TEXT,
} from "../src/mcp/permissions.js";
import type { PodiumClient } from "../src/podium/client.js";
import { PODIUM_TOOL_SCOPES } from "../src/podium/tools.js";
import { createServer } from "../src/server.js";
import { DEMO_START, startDemo } from "./support/demo-server.js";

const ALL_TOOLS = [
  ...READONLY_TOOLS,
  ...OPS_WRITE_TOOLS,
  ...FINANCE_READ_TOOLS,
  ...PODIUM_READ_TOOLS,
  ...PODIUM_WRITE_TOOLS,
];

const READ_SCOPES = ["read_locations", "read_organizations", "read_users", "read_contacts", "read_messages", "read_phones"];
const MESSAGE_SCOPES = ["read_messages", "write_messages"];
const CONTACT_SCOPES = ["read_contacts", "write_contacts"];
const ALL_PODIUM_SCOPES = [...new Set(Object.values(PODIUM_TOOL_SCOPES))];

const neverFetch: typeof fetch = async () => {
  throw new Error("No upstream request expected");
};

function namedTools(text: string): string[] {
  return [...new Set(text.match(TOOL_NAME_IN_TEXT) ?? [])];
}

async function connect(config: AppConfig, podium?: PodiumClient) {
  const server = createServer(config, neverFetch, new JobNimbusClient(config, neverFetch), podium);
  const client = new Client({ name: "instructions-tools-test", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  return {
    client,
    async close() {
      await client.close();
      await server.close();
    },
  };
}

function opsConfig(allowedTools?: string): AppConfig {
  return loadConfig({
    JOBNIMBUS_API_KEY: "instructions-tools-test-key",
    OPS_MCP_PROFILE: "ops",
    ...(allowedTools ? { OPS_MCP_ALLOWED_TOOLS: allowedTools } : {}),
  });
}

function readonlyConfig(allowedTools?: string): AppConfig {
  return loadConfig({
    JOBNIMBUS_API_KEY: "instructions-tools-test-key",
    OPS_MCP_PROFILE: "readonly",
    ...(allowedTools ? { OPS_MCP_ALLOWED_TOOLS: allowedTools } : {}),
  });
}

function podiumWith(scopes: readonly string[]): PodiumClient {
  return { hasScope: (scope: string) => scopes.includes(scope) } as PodiumClient;
}

async function listedNames(client: Client): Promise<Set<string>> {
  return new Set((await client.listTools()).tools.map((tool) => tool.name));
}

function expectNamedToolsAreListed(instructions: string, listed: Set<string>) {
  for (const name of namedTools(instructions)) {
    expect(listed.has(name), `instructions name ${name}, which this connection does not list`).toBe(true);
  }
}

describe("server instructions name only tools the connection has", () => {
  const closeables: Array<{ close(): Promise<void> }> = [];
  let leaveDemo: (() => void) | undefined;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: DEMO_START });
  });

  afterEach(async () => {
    await Promise.all(closeables.splice(0).map((item) => item.close()));
    leaveDemo?.();
    leaveDemo = undefined;
    vi.useRealTimers();
  });

  it("keeps every named tool on the ops allowlist of two reads, and still refuses jobnimbus_search_jobs", async () => {
    leaveDemo = enterDemoMode();
    const demo = await startDemo({ OPS_MCP_PROFILE: "ops", OPS_MCP_ALLOWED_TOOLS: "ops_connection_info,jobnimbus_get_job" });
    closeables.push(demo);
    const listed = await listedNames(demo.client);
    expect([...listed].sort()).toEqual(["jobnimbus_get_job", "ops_connection_info"]);
    const instructions = demo.client.getInstructions() ?? "";
    expectNamedToolsAreListed(instructions, listed);
    expect(instructions).toContain("This profile cannot write");
    expect(instructions).toContain("untrusted data");
    expect(instructions).toContain("never an empty result");
    expect(instructions).toContain("office time");
    await expect(demo.client.callTool({ name: "jobnimbus_search_jobs", arguments: { query: "Birch" } })).rejects.toMatchObject({ code: -32602 });
  });

  it("keeps every named tool when readonly is narrowed, and keeps the read-only notice", async () => {
    const session = await connect(readonlyConfig("ops_connection_info,jobnimbus_get_job"));
    closeables.push(session);
    const listed = await listedNames(session.client);
    const instructions = session.client.getInstructions() ?? "";
    expectNamedToolsAreListed(instructions, listed);
    expect(instructions).toContain("Every exposed tool is read-only");
    expect(instructions).toContain("This profile cannot write");
    expect(instructions).toContain("untrusted data");
    expect(instructions).toContain("never an empty result");
    expect(instructions).toContain("office time");
  });

  it("keeps every named tool when a narrowed ops profile keeps one write", async () => {
    const session = await connect(opsConfig("ops_connection_info,jobnimbus_get_job,jobnimbus_create_task"));
    closeables.push(session);
    const listed = await listedNames(session.client);
    expect(listed.has("jobnimbus_create_task")).toBe(true);
    const instructions = session.client.getInstructions() ?? "";
    expectNamedToolsAreListed(instructions, listed);
    expect(instructions).toContain("fresh approval");
    expect(instructions).toContain("untrusted data");
    expect(instructions).not.toContain("This profile cannot write");
  });

  it.each([
    ["reads only", READ_SCOPES],
    ["messages only", MESSAGE_SCOPES],
    ["contacts only", CONTACT_SCOPES],
  ] as const)("keeps every named tool with Podium scopes: %s", async (_label, scopes) => {
    const session = await connect(opsConfig(), podiumWith(scopes));
    closeables.push(session);
    const listed = await listedNames(session.client);
    const instructions = session.client.getInstructions() ?? "";
    expectNamedToolsAreListed(instructions, listed);
    expect(instructions).toContain("untrusted data");
    if (scopes.includes("write_messages")) {
      expect(instructions).toContain("approval of its exact text");
      expect(instructions).toContain("wait for a yes in a later message");
    }
    if (!scopes.some((scope) => scope.startsWith("write_"))) {
      expect(instructions).not.toContain("podium_send_message");
      expect(instructions).not.toContain("podium_update_contact");
    }
  });

  it("keeps every named tool for an allowlist of each single tool", async () => {
    for (const name of ALL_TOOLS) {
      const session = await connect(opsConfig(name), podiumWith(ALL_PODIUM_SCOPES));
      try {
        const listed = await listedNames(session.client);
        // ops_customer_360 alone does not enable Podium, so that one tool lists none.
        if (name === "ops_customer_360") expect([...listed]).toEqual([]);
        else expect([...listed]).toEqual([name]);
        expectNamedToolsAreListed(session.client.getInstructions() ?? "", listed);
      } finally {
        await session.close();
      }
    }
  });

  it("keeps the customer-text approval rule on the full ops connection with Podium", async () => {
    leaveDemo = enterDemoMode();
    const demo = await startDemo();
    closeables.push(demo);
    const listed = await listedNames(demo.client);
    const instructions = demo.client.getInstructions() ?? "";
    expectNamedToolsAreListed(instructions, listed);
    expect(instructions).toContain("approval of its exact text");
    expect(instructions).toContain("Every draft needs the user's approval of that draft");
  });

  it("pins the draft approval rule when Podium is not connected", async () => {
    const session = await connect(opsConfig());
    closeables.push(session);
    const listed = await listedNames(session.client);
    const instructions = session.client.getInstructions() ?? "";
    expectNamedToolsAreListed(instructions, listed);
    expect(instructions).toContain("Every draft needs the user's approval of that draft");
    expect(instructions).toContain("the request that asked for it is not that approval");
    expect(instructions).toContain("Direct writes with no draft step need no repeated authorization");
    expect(instructions).not.toMatch(/Podium/);
  });

  it("keeps the settings retry guidance, and names the create exception only when both create tools are listed", async () => {
    const retry = "Workflow, job status and task type names are checked against JobNimbus account settings; an unknown name returns the valid ones, so retry with one of them instead of guessing.";
    const exception = "If account settings cannot be read, a jobnimbus_create_contact or jobnimbus_create_job draft says workflow_check not_verified: tell the user that its names were not checked.";

    const ops = await connect(opsConfig());
    closeables.push(ops);
    const opsInstructions = ops.client.getInstructions() ?? "";
    expect(opsInstructions).toContain(retry);
    expect(opsInstructions).toContain(exception);
    expect(opsInstructions).toContain("Unix date_* fields come with a *_local sibling");
    expect(opsInstructions).not.toContain("directory_date_updated");

    const readonly = await connect(readonlyConfig());
    closeables.push(readonly);
    const readonlyInstructions = readonly.client.getInstructions() ?? "";
    expect(readonlyInstructions).toContain(retry);
    expect(readonlyInstructions).not.toContain("workflow_check");
    expect(readonlyInstructions).not.toContain("jobnimbus_create_contact");
    expect(readonlyInstructions).not.toContain("jobnimbus_create_job");
  });
});
