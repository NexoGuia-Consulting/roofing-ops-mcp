#!/usr/bin/env node
import { loadConfig } from "./config.js";
import { SERVER_NAME } from "./changelog.js";
import { createDemoBackend, demoRequested, enterDemoMode } from "./demo/index.js";
import { processEnvironment } from "./mcp/permissions.js";
import { startServer } from "./server.js";

async function main(): Promise<void> {
  const environment = processEnvironment();
  const config = loadConfig(environment, { demo: demoRequested(environment, process.argv.slice(2)) });
  if (config.demo) {
    enterDemoMode();
    await startServer(config, createDemoBackend().serverParts(config));
    console.error(`${SERVER_NAME} DEMO: fictional Summit Roofing Co. data, no network, writes kept in memory`);
  } else {
    await startServer(config);
  }
  console.error(
    `${SERVER_NAME} started with profile=${config.permissionProfile} tools=${config.allowedTools.length}`,
  );
}

main().catch((error: unknown) => {
  const message =
    error instanceof Error ? error.message : "Unknown startup failure";
  console.error(`${SERVER_NAME} failed to start: ${message}`);
  process.exitCode = 1;
});
