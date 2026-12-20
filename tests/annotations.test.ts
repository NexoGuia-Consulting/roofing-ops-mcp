import { McpServer } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import type { AppConfig } from "../src/config.js";
import type { JobNimbusClient } from "../src/jobnimbus/client.js";
import {
  FINANCE_READ_TOOLS, OPS_WRITE_TOOLS, PODIUM_READ_TOOLS, PODIUM_WRITE_TOOLS, READONLY_TOOLS, resolvePermissions,
} from "../src/mcp/permissions.js";
import { registerTools } from "../src/mcp/register-tools.js";
import type { PodiumClient } from "../src/podium/client.js";

/**
 * Tool annotations match what each tool does, over
 * every tool registered for ops with Podium connected and every Podium scope
 * granted. No API calls.
 */
const READ_LISTS = new Set<string>([...READONLY_TOOLS, ...FINANCE_READ_TOOLS, ...PODIUM_READ_TOOLS]);
/** Saves a draft on this server and changes nothing outside it, so it is read-only; it sits with the send in the write list. */
const DRAFT_ONLY = "podium_preview_message";
/** Reads where a draft stands, for the card; it sits with the send in the write list too. */
const DRAFT_STATUS = "podium_message_draft_status";
const WRITE_LISTS = new Set<string>([...OPS_WRITE_TOOLS, ...PODIUM_WRITE_TOOLS]);

const ops = resolvePermissions({ OPS_MCP_PROFILE: "ops" });
const config: AppConfig = {
  jobNimbusApiKey: "annotations-test-key-never-returned",
  jobNimbusBaseUrl: "https://app.jobnimbus.com/api1",
  requestTimeoutMs: 1_000,
  maxResponseBytes: 16_384,
  maxPageSize: 100,
  permissionProfile: "ops",
  allowedTools: ops.allowedTools,
  allowlistOverride: false,
};

async function opsWithPodium() {
  const server = new McpServer({ name: "annotations-test", version: "1.0.0" });
  registerTools(server, {} as JobNimbusClient, config, { hasScope: () => true } as unknown as PodiumClient);
  const client = new Client({ name: "annotations-test", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  const tools = (await client.listTools()).tools;
  await client.close();
  return tools;
}

describe("tool annotations (ops with Podium)", () => {
  it("covers the whole ops catalog with Podium", async () => {
    const tools = await opsWithPodium();
    // Every Podium scope is granted here, so podium_create_appointment is included too (52 tools when write_appointments is not granted).
    expect(tools).toHaveLength(53);
    expect(tools.map((tool) => tool.name)).toContain("podium_create_appointment");
    for (const tool of tools) {
      expect(READ_LISTS.has(tool.name) || WRITE_LISTS.has(tool.name), `${tool.name} is in a permissions list`).toBe(true);
      expect(tool.annotations, `${tool.name} has annotations`).toBeDefined();
    }
  });

  it("marks a tool readOnlyHint only when it is in a read list of permissions.ts, except the message preview and its draft's state", async () => {
    for (const tool of await opsWithPodium()) {
      if (tool.name === DRAFT_ONLY) {
        expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true });
        continue;
      }
      if (tool.name === DRAFT_STATUS) {
        expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
        continue;
      }
      if (tool.annotations?.readOnlyHint === true) expect(READ_LISTS.has(tool.name), tool.name).toBe(true);
      if (READ_LISTS.has(tool.name)) expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
    }
  });

  it("marks every write readOnlyHint false", async () => {
    const writes = (await opsWithPodium()).filter((tool) => WRITE_LISTS.has(tool.name) && tool.name !== DRAFT_ONLY && tool.name !== DRAFT_STATUS);
    expect(writes.length).toBeGreaterThan(0);
    for (const tool of writes) expect(tool.annotations?.readOnlyHint, tool.name).toBe(false);
  });

  it("marks every update_ and deactivate_ tool destructive", async () => {
    const overwrites = (await opsWithPodium()).filter((tool) => /update_|deactivate_/.test(tool.name));
    expect(overwrites.map((tool) => tool.name).sort()).toEqual([
      "jobnimbus_deactivate_task", "jobnimbus_update_job", "jobnimbus_update_job_status",
      "jobnimbus_update_note", "jobnimbus_update_task", "podium_update_contact",
    ]);
    for (const tool of overwrites) expect(tool.annotations?.destructiveHint, tool.name).toBe(true);
  });

  it("marks the Podium send destructive and not idempotent", async () => {
    const byName = new Map((await opsWithPodium()).map((tool) => [tool.name, tool.annotations]));
    for (const name of ["podium_send_message", "podium_send_approved_message"]) {
      expect(byName.get(name), name).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
    }
    expect([...byName.keys()].filter((name) => /(?:^|_)reviews?(?:_|$)/.test(name))).toEqual([]);
  });

  it("keeps JobNimbus creates non-destructive, with the right idempotentHint", async () => {
    const byName = new Map((await opsWithPodium()).map((tool) => [tool.name, tool.annotations]));
    for (const name of ["jobnimbus_create_contact", "jobnimbus_create_job", "jobnimbus_create_task", "jobnimbus_create_note", "jobnimbus_create_work_order"]) {
      expect(byName.get(name)?.destructiveHint, name).toBe(false);
    }
    expect(byName.get("jobnimbus_update_job")?.idempotentHint).toBe(false);
    for (const name of ["jobnimbus_update_task", "jobnimbus_update_note", "jobnimbus_update_job_status", "jobnimbus_deactivate_task"]) {
      expect(byName.get(name)?.idempotentHint, name).toBe(true);
    }
  });

  it("marks both Podium contact writes destructive and not idempotent (a call saves a new draft, a confirm applies its draft once)", async () => {
    const byName = new Map((await opsWithPodium()).map((tool) => [tool.name, tool.annotations]));
    for (const name of ["podium_create_contact", "podium_update_contact"]) expect(byName.get(name)).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
  });
});
