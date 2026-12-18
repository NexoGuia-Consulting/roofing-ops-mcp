import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { financeReadTools, opsWriteTools, readonlyTools } from "./smoke-tools.mjs";

const profile = (process.env.OPS_MCP_SMOKE_PROFILE ?? "readonly").toLowerCase();
const expectedTools =
  profile === "ops" || profile === "admin"
    ? [...readonlyTools, ...opsWriteTools, ...financeReadTools].sort()
    : [...readonlyTools].sort();

const client = new Client({
  name: "roofing-ops-mcp-smoke-test",
  version: "1.0.0",
});

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [process.env.OPS_MCP_VALIDATION_ENTRY ?? "dist/index.js"],
  cwd: process.cwd(),
  env: {
    PATH: process.env.PATH ?? "",
    JOBNIMBUS_API_KEY: "local-smoke-test-placeholder",
    OPS_MCP_PROFILE: profile,
  },
  stderr: "pipe",
});

try {
  await client.connect(transport);
  const response = await client.listTools();
  const actualTools = response.tools.map((tool) => tool.name).sort();
  if (JSON.stringify(actualTools) !== JSON.stringify(expectedTools)) {
    throw new Error(
      `Unexpected MCP tools for profile=${profile}: ${actualTools.join(", ")}`,
    );
  }
  process.stdout.write(
    `STDIO smoke test passed: profile=${profile} tools=${actualTools.length}\n`,
  );
} finally {
  await client.close();
}
