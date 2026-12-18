import { parseDemoFlag, type AppConfig } from "../config.js";
import { JobNimbusClient } from "../jobnimbus/client.js";
import { setAppLinkBase } from "../jobnimbus/job-context.js";
import { clearSharedJobIndexes } from "../jobnimbus/search-jobs.js";
import type { EnvironmentVariables } from "../mcp/permissions.js";
import type { ServerParts } from "../server.js";
import { buildDemoDataset } from "./dataset/index.js";
import { buildPodiumDataset } from "./dataset/podium.js";
import { createDemoFetch, installNetworkTrap } from "./fetch.js";
import { jobNimbusHandlers } from "./jobnimbus-api.js";
import { createDemoPodiumClient } from "./podium-wiring.js";
import { createPodiumState, podiumHandler, type PodiumState } from "./podium.js";
import { createDemoState, type DemoState } from "./state.js";

/**
 * Demo mode: the real server and the real JobNimbus and Podium clients over a
 * fictional account kept in memory. Only the local server (src/index.ts)
 * starts it; the Worker never imports this folder (tests/demo-guard.test.ts).
 */

/** Reserved domain (RFC 2606): the demo's records have no page on the real web app. */
const DEMO_APP_LINK_BASE = "https://app.jobnimbus.example";

/** True with --demo or OPS_MCP_DEMO=1. An OPS_MCP_DEMO value that is neither on nor off always throws. */
export function demoRequested(environment: EnvironmentVariables, args: readonly string[]): boolean {
  const flag = parseDemoFlag(environment.OPS_MCP_DEMO);
  return flag || args.includes("--demo");
}

/**
 * Prepares the process for the demo, once and before the server starts: the
 * global fetch always fails from here on, and links to JobNimbus pages point
 * to a domain that does not exist. Returns a function that undoes both, for tests.
 */
export function enterDemoMode(): () => void {
  const restoreFetch = installNetworkTrap();
  const restoreLinks = setAppLinkBase(DEMO_APP_LINK_BASE);
  return () => {
    restoreLinks();
    restoreFetch();
  };
}

export interface DemoBackend {
  readonly jobnimbus: DemoState;
  readonly podium: PodiumState;
  /** The parts that make createServer answer from this account. */
  serverParts(config: AppConfig): ServerParts;
}

/** A fresh copy of the demo account, with its dates relative to `now`. */
export function createDemoBackend(now: () => number = Date.now): DemoBackend {
  const startedAt = now();
  const dataset = buildDemoDataset(startedAt);
  const jobnimbus = createDemoState(dataset, now);
  const podium = createPodiumState(buildPodiumDataset(startedAt, dataset), now);
  const fetchImplementation = createDemoFetch({ ...jobNimbusHandlers(jobnimbus), podium: podiumHandler(podium) });
  // A job created or renamed in the demo can be searched at once, not after the index expires.
  clearSharedJobIndexes();
  jobnimbus.addJobWriteListener(() => clearSharedJobIndexes());
  return {
    jobnimbus,
    podium,
    serverParts: (config) => ({
      fetchImplementation,
      client: new JobNimbusClient(config, fetchImplementation),
      podium: createDemoPodiumClient(fetchImplementation, config.requestTimeoutMs, now),
    }),
  };
}
