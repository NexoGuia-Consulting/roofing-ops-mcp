import { describe, expect, it } from "vitest";
import {
  JOBNIMBUS_DEFAULT_BASE_URL,
  loadConfig,
  normalizeJobNimbusBaseUrl,
} from "../src/config.js";
import {
  FINANCE_READ_TOOLS,
  OPS_WRITE_TOOLS,
  PODIUM_READ_TOOLS,
  PODIUM_WRITE_TOOLS,
  READONLY_TOOLS,
  resolvePermissions,
} from "../src/mcp/permissions.js";

describe("configuration", () => {
  it("requires the API key without returning it in an error", () => {
    expect(() => loadConfig({})).toThrow(
      "Missing required environment variable: JOBNIMBUS_API_KEY",
    );
  });

  it("loads safe defaults including readonly profile", () => {
    const config = loadConfig({ JOBNIMBUS_API_KEY: "unit-test-key" });
    expect(config.jobNimbusBaseUrl).toBe(JOBNIMBUS_DEFAULT_BASE_URL);
    expect(config.maxPageSize).toBe(100);
    expect(config.jobNimbusApiKey).toBe("unit-test-key");
    expect(config.permissionProfile).toBe("readonly");
    expect(config.allowedTools).toEqual([...READONLY_TOOLS]);
  });

  it("rejects non-official, insecure, credential-bearing, or ported base URLs", () => {
    expect(() =>
      normalizeJobNimbusBaseUrl("http://app.jobnimbus.com/api1"),
    ).toThrow(/exactly https:\/\/app\.jobnimbus\.com\/api1/);
    expect(() =>
      normalizeJobNimbusBaseUrl("https://attacker.invalid/api1"),
    ).toThrow();
    expect(() =>
      normalizeJobNimbusBaseUrl(
        "https://user:pass@app.jobnimbus.com/api1",
      ),
    ).toThrow();
    expect(() =>
      normalizeJobNimbusBaseUrl("https://app.jobnimbus.com:8443/api1"),
    ).toThrow(/exactly/);
    expect(() =>
      normalizeJobNimbusBaseUrl("https://app.jobnimbus.com/api1?x=1"),
    ).toThrow();
    expect(() =>
      normalizeJobNimbusBaseUrl("https://app.jobnimbus.com/api1#frag"),
    ).toThrow();
    expect(() =>
      normalizeJobNimbusBaseUrl("https://app.jobnimbus.com/api2"),
    ).toThrow();
    expect(() =>
      normalizeJobNimbusBaseUrl("https://app.jobnimbus.com/api1/extra"),
    ).toThrow();
  });

  it("accepts the official URL and harmless trailing slash; default port 443 is ok", () => {
    expect(normalizeJobNimbusBaseUrl("https://app.jobnimbus.com/api1")).toBe(
      "https://app.jobnimbus.com/api1",
    );
    expect(normalizeJobNimbusBaseUrl("https://app.jobnimbus.com/api1/")).toBe(
      "https://app.jobnimbus.com/api1",
    );
    // URL parser treats :443 as the default HTTPS port (empty `port`).
    expect(
      normalizeJobNimbusBaseUrl("https://app.jobnimbus.com:443/api1"),
    ).toBe("https://app.jobnimbus.com/api1");
  });

  it("rejects unsafe numeric limits", () => {
    expect(() =>
      loadConfig({
        JOBNIMBUS_API_KEY: "unit-test-key",
        JOBNIMBUS_MAX_PAGE_SIZE: "10000",
      }),
    ).toThrow();
  });
});

describe("permission profiles", () => {
  it("defaults to readonly", () => {
    const resolved = resolvePermissions({});
    expect(resolved.profile).toBe("readonly");
    expect(resolved.allowedTools).toEqual([...READONLY_TOOLS]);
  });

  it("expands ops to include write tools", () => {
    const resolved = resolvePermissions({ OPS_MCP_PROFILE: "ops" });
    expect(resolved.profile).toBe("ops");
    expect(resolved.allowedTools).toEqual([
      ...READONLY_TOOLS,
      ...OPS_WRITE_TOOLS,
      ...FINANCE_READ_TOOLS,
      ...PODIUM_READ_TOOLS,
      ...PODIUM_WRITE_TOOLS,
    ]);
  });

  it("keeps admin aligned with ops until broader scopes exist", () => {
    const resolved = resolvePermissions({ OPS_MCP_PROFILE: "admin" });
    expect(resolved.profile).toBe("admin");
    expect(resolved.allowedTools).toEqual([
      ...READONLY_TOOLS,
      ...OPS_WRITE_TOOLS,
      ...FINANCE_READ_TOOLS,
      ...PODIUM_READ_TOOLS,
      ...PODIUM_WRITE_TOOLS,
    ]);
  });

  it("never exposes finance tools to the readonly profile", () => {
    const resolved = resolvePermissions({ OPS_MCP_PROFILE: "readonly" });
    for (const name of FINANCE_READ_TOOLS) expect(resolved.allowedTools).not.toContain(name);
    for (const name of [...PODIUM_READ_TOOLS, ...PODIUM_WRITE_TOOLS]) expect(resolved.allowedTools).not.toContain(name);
    expect(() => resolvePermissions({ OPS_MCP_PROFILE: "readonly", OPS_MCP_ALLOWED_TOOLS: "jobnimbus_list_finance_records" })).toThrow();
  });

  it("intersects OPS_MCP_ALLOWED_TOOLS with the profile", () => {
    const resolved = resolvePermissions({
      OPS_MCP_PROFILE: "ops",
      OPS_MCP_ALLOWED_TOOLS:
        "ops_connection_info,jobnimbus_create_task,jobnimbus_get_job",
    });
    expect(resolved.allowlistOverride).toBe(true);
    expect(resolved.allowedTools).toEqual([
      "ops_connection_info",
      "jobnimbus_create_task",
      "jobnimbus_get_job",
    ]);
  });

  it("rejects allowlisted write tools under readonly profile", () => {
    expect(() =>
      resolvePermissions({
        OPS_MCP_PROFILE: "readonly",
        OPS_MCP_ALLOWED_TOOLS: "jobnimbus_create_task",
      }),
    ).toThrow(/does not intersect/);
  });

  it("rejects unknown profiles and tool names", () => {
    expect(() =>
      resolvePermissions({ OPS_MCP_PROFILE: "superuser" }),
    ).toThrow(/OPS_MCP_PROFILE/);
    expect(() =>
      resolvePermissions({
        OPS_MCP_ALLOWED_TOOLS: "not_a_real_tool",
      }),
    ).toThrow(/unknown tool/);
  });
});
