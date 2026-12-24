import { spawnSync } from "node:child_process";
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const VERSION = "10.34.9";
const COMMAND = "requested-command";
const COREPACK_STACK = "COREPACK_STACK_TRACE_MARKER";
const NPM_FAILURE = `Could not install pnpm ${VERSION} with npm. Check that npm can reach its registry.`;
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function writeExec(path: string, body: string) {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

function stubEnv(home: string, stubs: string, log: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key === "COREPACK_HOME" || key.startsWith("XDG_") || key.startsWith("npm_config_")) continue;
    env[key] = value;
  }
  env.HOME = home;
  env.PATH = `${stubs}:/usr/bin:/bin`;
  env.STUB_LOG = log;
  return env;
}

function logLines(log: string): string[] {
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8").split("\n").filter(Boolean);
}

function calls(log: string, name: string): string[] {
  return logLines(log).filter((line) => line === name || line.startsWith(`${name} `));
}

function pnpmStub(logVar = "STUB_LOG"): string {
  return `#!/bin/bash
echo "pnpm $*" >> "$${logVar}"
if [[ "$1" == "--version" ]]; then
  echo "${VERSION}"
  exit 0
fi
exit 0
`;
}

function brokenPnpmStub(): string {
  return `#!/bin/bash
echo "pnpm $*" >> "$STUB_LOG"
echo "${COREPACK_STACK}" >&2
echo "    at broken.corepack.shim" >&2
exit 1
`;
}

type Fixture = {
  root: string;
  checkout: string;
  home: string;
  stubs: string;
  log: string;
  env: NodeJS.ProcessEnv;
};

function fixture(): Fixture {
  for (const dir of ["/usr/bin", "/bin"]) {
    expect(existsSync(join(dir, "pnpm")), `${dir}/pnpm`).toBe(false);
    expect(existsSync(join(dir, "corepack")), `${dir}/corepack`).toBe(false);
  }

  const root = mkdtempSync(join(tmpdir(), "session-script-"));
  roots.push(root);
  const checkout = join(root, "checkout");
  const home = join(root, "home");
  const stubs = join(root, "stubs");
  const log = join(root, "stub.log");
  mkdirSync(join(checkout, "scripts"), { recursive: true });
  mkdirSync(home);
  mkdirSync(stubs);
  copyFileSync("scripts/session.sh", join(checkout, "scripts", "session.sh"));
  writeFileSync(join(checkout, "package.json"), `${JSON.stringify({ packageManager: `pnpm@${VERSION}` }, null, 2)}\n`);
  writeFileSync(join(checkout, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  symlinkSync(process.execPath, join(stubs, "node"));
  writeFileSync(log, "");
  return { root, checkout, home, stubs, log, env: stubEnv(home, stubs, log) };
}

function run(fix: Fixture) {
  return spawnSync("bash", [join(fix.checkout, "scripts", "session.sh"), COMMAND], {
    cwd: fix.checkout,
    env: fix.env,
    encoding: "utf8",
  });
}

function addPnpm(stubs: string) {
  writeExec(join(stubs, "pnpm"), pnpmStub());
}

function addNpm(stubs: string, options: { fail?: boolean } = {}) {
  writeExec(join(stubs, "npm"), `#!/bin/bash
echo "npm $*" >> "$STUB_LOG"
if [[ "${options.fail ? "1" : "0"}" == "1" ]]; then
  echo "npm failed to install" >&2
  exit 1
fi
prefix=""
prev=""
for arg in "$@"; do
  if [[ "$prev" == "--prefix" ]]; then prefix="$arg"; fi
  prev="$arg"
done
if [[ -z "$prefix" ]]; then
  echo "npm stub needs --prefix" >&2
  exit 1
fi
mkdir -p "$prefix/node_modules/.bin"
cat > "$prefix/node_modules/.bin/pnpm" << 'EOF'
${pnpmStub()}EOF
chmod +x "$prefix/node_modules/.bin/pnpm"
exit 0
`);
}

function addCorepack(stubs: string, mode: "ok" | "error" | "broken-pnpm") {
  if (mode === "error") {
    writeExec(join(stubs, "corepack"), `#!/bin/bash
echo "corepack $*" >> "$STUB_LOG"
echo "${COREPACK_STACK}" >&2
echo "    at corepack.verify" >&2
exit 1
`);
    return;
  }
  const pnpmBody = mode === "ok" ? pnpmStub() : brokenPnpmStub();
  writeExec(join(stubs, "corepack"), `#!/bin/bash
echo "corepack $*" >> "$STUB_LOG"
dir=""
prev=""
for arg in "$@"; do
  if [[ "$prev" == "--install-directory" ]]; then dir="$arg"; fi
  prev="$arg"
done
if [[ -z "$dir" ]]; then
  echo "corepack stub needs --install-directory" >&2
  exit 1
fi
mkdir -p "$dir"
cat > "$dir/pnpm" << 'EOF'
${pnpmBody}EOF
chmod +x "$dir/pnpm"
exit 0
`);
}

function expectNpmFallback(log: string, checkout: string, home: string) {
  const npm = calls(log, "npm");
  expect(npm.length).toBeGreaterThan(0);
  const install = npm.find((line) => line.includes(" install "));
  expect(install, npm.join("\n")).toBeTruthy();
  expect(install).toContain(`pnpm@${VERSION}`);
  expect(install).toContain("--prefix");
  expect(install).toContain("--no-save");
  expect(install).toContain("--ignore-scripts");
  expect(install).toContain("--no-audit");
  expect(install).toContain("--no-fund");
  expect(install).not.toMatch(/(^| )-g( |$)|--global/);
  const prefix = install!.split(" --prefix ")[1]?.split(" ")[0];
  expect(prefix).toBeTruthy();
  expect(prefix!.startsWith(join(home, ".cache", "roofing-ops-mcp"))).toBe(true);
  expect(prefix!.startsWith(checkout)).toBe(false);
}

function cacheEntries(home: string): string[] {
  const cache = join(home, ".cache", "roofing-ops-mcp");
  return existsSync(cache) ? readdirSync(cache) : [];
}

describe("scripts/session.sh", () => {
  it("uses the pinned pnpm on PATH and runs neither Corepack nor npm", () => {
    const fix = fixture();
    addPnpm(fix.stubs);
    addCorepack(fix.stubs, "ok");
    addNpm(fix.stubs);
    const result = run(fix);
    expect(result.status, result.stderr).toBe(0);
    expect(calls(fix.log, "corepack")).toEqual([]);
    expect(calls(fix.log, "npm")).toEqual([]);
    expect(calls(fix.log, "pnpm").some((line) => line.includes(COMMAND))).toBe(true);
  });

  it("uses Corepack when pnpm is missing and does not run npm", () => {
    const fix = fixture();
    addCorepack(fix.stubs, "ok");
    addNpm(fix.stubs);
    const result = run(fix);
    expect(result.status, result.stderr).toBe(0);
    expect(calls(fix.log, "corepack").length).toBeGreaterThan(0);
    expect(calls(fix.log, "npm")).toEqual([]);
    expect(calls(fix.log, "pnpm").some((line) => line.includes(COMMAND))).toBe(true);
  });

  it("installs pnpm with npm when Corepack is missing and runs the requested command", () => {
    const fix = fixture();
    addNpm(fix.stubs);
    const result = run(fix);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expectNpmFallback(fix.log, fix.checkout, fix.home);
    expect(calls(fix.log, "pnpm").some((line) => line.includes(COMMAND))).toBe(true);
  });

  it.each(["error", "broken-pnpm"] as const)(
    "falls back to npm when Corepack %s and hides the Corepack stack trace",
    (mode) => {
      const fix = fixture();
      addCorepack(fix.stubs, mode);
      addNpm(fix.stubs);
      const result = run(fix);
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      expect(`${result.stdout}${result.stderr}`).not.toContain(COREPACK_STACK);
      expectNpmFallback(fix.log, fix.checkout, fix.home);
      expect(calls(fix.log, "pnpm").some((line) => line.includes(COMMAND))).toBe(true);
    },
  );

  it("does not call npm again on a second run after an npm install", () => {
    const fix = fixture();
    addNpm(fix.stubs);
    const first = run(fix);
    expect(first.status, `${first.stdout}\n${first.stderr}`).toBe(0);
    writeFileSync(fix.log, "");
    const second = run(fix);
    expect(second.status, `${second.stdout}\n${second.stderr}`).toBe(0);
    expect(calls(fix.log, "npm")).toEqual([]);
    expect(calls(fix.log, "pnpm").some((line) => line.includes(COMMAND))).toBe(true);
  });

  it("repairs a damaged cache folder and does not call npm on the next run", () => {
    const fix = fixture();
    addNpm(fix.stubs);
    mkdirSync(join(fix.home, ".cache", "roofing-ops-mcp", `pnpm-${VERSION}`, "node_modules"), { recursive: true });
    const first = run(fix);
    expect(first.status, `${first.stdout}\n${first.stderr}`).toBe(0);
    expect(calls(fix.log, "pnpm").some((line) => line.includes(COMMAND))).toBe(true);
    writeFileSync(fix.log, "");
    const second = run(fix);
    expect(second.status, `${second.stdout}\n${second.stderr}`).toBe(0);
    expect(calls(fix.log, "npm")).toEqual([]);
    expect(calls(fix.log, "pnpm").some((line) => line.includes(COMMAND))).toBe(true);
  });

  it("exits with one clear message and runs no pnpm command when npm also fails", () => {
    const fix = fixture();
    addNpm(fix.stubs, { fail: true });
    const result = run(fix);
    expect(result.status).not.toBe(0);
    expect(calls(fix.log, "npm").length).toBeGreaterThan(0);
    expect(calls(fix.log, "pnpm")).toEqual([]);
    expect(result.stdout.trim()).toBe("");
    expect(result.stderr.trim()).toBe(NPM_FAILURE);
    expect(cacheEntries(fix.home)).toEqual([]);
  });
});
