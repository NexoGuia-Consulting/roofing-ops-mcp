import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Starts the remote Worker with the repo's wrangler and fictional secrets, then
 * checks that / answers and /mcp refuses a request without a token.
 *
 * wrangler.jsonc lists the required secrets. Passing --env-file makes wrangler
 * skip .dev.vars (getVarsForDev in wrangler 4.156.2), so a developer's file is
 * never read.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WRANGLER = join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
const TIME_LIMIT_MS = 45_000;
const OUTPUT_TAIL = 40;
const READY = /Ready on https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)/;
const RUNTIME_FAILED = /Workers runtime failed to start/;

const folder = mkdtempSync(join(tmpdir(), "roofing-ops-worker-smoke-"));
const envFile = join(folder, "secrets.env");
writeFileSync(
  envFile,
  [
    "JOBNIMBUS_API_KEY=fictional-worker-smoke-jobnimbus-key",
    "ACCESS_CLIENT_ID=fictional-worker-smoke-access-id",
    "ACCESS_CLIENT_SECRET=fictional-worker-smoke-access-secret",
    "CONSENT_SECRET=fictional-worker-smoke-consent-secret-32",
    'USER_ROLES={"ops@summit-roofing.example":"ops"}',
    "",
  ].join("\n"),
);

let child;
let output = "";
let exitCode = 0;
let shutdownPromise;

function stripAnsi(text) {
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}

function tail(text) {
  return stripAnsi(text).trimEnd().split("\n").slice(-OUTPUT_TAIL).join("\n");
}

function stopGroup(signal) {
  if (!child?.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    // The group is already gone.
  }
}

function removeFolder() {
  rmSync(folder, { recursive: true, force: true });
}

function shutdown() {
  shutdownPromise ??= (async () => {
    stopGroup("SIGTERM");
    if (child) {
      await Promise.race([
        new Promise((resolve) => child.once("exit", resolve)),
        new Promise((resolve) => setTimeout(resolve, 2_000)),
      ]);
      stopGroup("SIGKILL");
    }
    removeFolder();
  })();
  return shutdownPromise;
}

function fail(reason) {
  exitCode = 1;
  process.stderr.write(`${reason}\n`);
  if (output.trim()) process.stderr.write(`${tail(output)}\n`);
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    exitCode = 1;
    void shutdown().finally(() => process.exit(exitCode));
  });
}

const deadline = Date.now() + TIME_LIMIT_MS;

child = spawn(
  process.execPath,
  [
    WRANGLER,
    "dev",
    "--config",
    "wrangler.jsonc",
    "--local",
    "--ip",
    "127.0.0.1",
    "--port",
    "0",
    "--persist-to",
    folder,
    "--env-file",
    envFile,
    "--show-interactive-dev-session=false",
  ],
  {
    cwd: ROOT,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      WRANGLER_SEND_METRICS: "false",
      CLOUDFLARE_CF_FETCH_ENABLED: "false",
      WRANGLER_HIDE_BANNER: "true",
      WRANGLER_LOG_PATH: folder,
      WRANGLER_CACHE_DIR: folder,
    },
  },
);

child.stdout.on("data", (chunk) => {
  output += chunk;
});
child.stderr.on("data", (chunk) => {
  output += chunk;
});

const exited = new Promise((resolve) => {
  child.on("exit", (code, signal) => resolve({ code, signal }));
  child.on("error", (error) => resolve({ error }));
});

function remaining() {
  return Math.max(0, deadline - Date.now());
}

async function waitForReady() {
  while (Date.now() < deadline) {
    const plain = stripAnsi(output);
    if (RUNTIME_FAILED.test(plain)) throw new Error("the Workers runtime failed to start.");
    const match = plain.match(READY);
    if (match) return Number(match[1]);
    const result = await Promise.race([
      exited.then((value) => ({ exited: value })),
      new Promise((resolve) => setTimeout(() => resolve(null), 50)),
    ]);
    if (result?.exited) {
      const detail = result.exited.code ?? result.exited.signal ?? result.exited.error;
      throw new Error(`wrangler exited before it was ready (${detail}).`);
    }
  }
  throw new Error("timed out waiting for wrangler.");
}

async function get(port, path) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    redirect: "manual",
    signal: AbortSignal.timeout(remaining() || 1),
  });
  return response.status;
}

try {
  const port = await waitForReady();
  const home = await get(port, "/");
  if (home !== 200) throw new Error(`GET / returned ${home}, expected 200.`);
  const mcp = await get(port, "/mcp");
  if (mcp !== 401) throw new Error(`GET /mcp without a token returned ${mcp}, expected 401.`);
  process.stdout.write("Worker smoke test passed: / 200, /mcp 401\n");
} catch (error) {
  fail(`Worker smoke test failed: ${error instanceof Error ? error.message : error}`);
} finally {
  await shutdown();
}

process.exit(exitCode);
