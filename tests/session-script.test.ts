import { spawnSync } from "node:child_process";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const VERSION = "10.34.9";
const COMMAND = "requested-command";
const COREPACK_STACK = "COREPACK_STACK_TRACE_MARKER";
const NPM_FAILURE = `Could not install pnpm ${VERSION} with npm. Check that npm can reach its registry.`;
const BASH = existsSync("/bin/bash") ? "/bin/bash" : "/usr/bin/bash";
const SYSTEM_TOOLS = ["dirname", "mkdir", "mktemp", "rm", "mv", "cmp", "cat", "chmod", "kill"];
const WORKSPACE_PATHS: [string, string][] = [
  ["/workspace/.cache/corepack", "codex-cloud/corepack"],
  ["/workspace/.local/bin", "codex-cloud/local-bin"],
  ["/workspace/.config", "codex-cloud/config"],
  ["/workspace/.cache/pnpm-store", "codex-cloud/pnpm-store"],
];
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function writeExec(path: string, body: string) {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

function systemTool(name: string): string {
  for (const dir of ["/usr/bin", "/bin"]) {
    const path = join(dir, name);
    if (existsSync(path)) return path;
  }
  throw new Error(`Missing system tool ${name}`);
}

function stubEnv(home: string, stubs: string, tools: string, log: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key === "COREPACK_HOME" || key.startsWith("XDG_") || key.startsWith("npm_config_")) continue;
    env[key] = value;
  }
  env.HOME = home;
  env.PATH = `${stubs}:${tools}`;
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

function loggedPrefix(log: string): string {
  const line = logLines(log).find((entry) => entry.startsWith("prefix:"));
  expect(line, logLines(log).join("\n")).toBeTruthy();
  return line!.slice("prefix:".length);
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

function isolateSessionScript(root: string, checkout: string) {
  const original = readFileSync("scripts/session.sh", "utf8");
  for (const [path] of WORKSPACE_PATHS) expect(original).toContain(path);
  let copied = original;
  for (const [path, redirected] of WORKSPACE_PATHS) {
    const target = join(root, redirected);
    copied = copied.split(`-d ${path}`).join(`-d "${target}"`);
    copied = copied.split(path).join(target);
  }
  for (const [path] of WORKSPACE_PATHS) expect(copied).not.toContain(path);
  expect(copied).not.toContain("/workspace");
  writeFileSync(join(checkout, "scripts", "session.sh"), copied);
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
  const root = mkdtempSync(join(tmpdir(), "session script "));
  roots.push(root);
  const checkout = join(root, "checkout");
  const home = join(root, "home");
  const stubs = join(root, "stubs");
  const tools = join(root, "tools");
  const log = join(root, "stub.log");
  mkdirSync(join(checkout, "scripts"), { recursive: true });
  mkdirSync(home);
  mkdirSync(stubs);
  mkdirSync(tools);
  isolateSessionScript(root, checkout);
  writeFileSync(join(checkout, "package.json"), `${JSON.stringify({ packageManager: `pnpm@${VERSION}` }, null, 2)}\n`);
  writeFileSync(join(checkout, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  symlinkSync(process.execPath, join(stubs, "node"));
  for (const name of SYSTEM_TOOLS) symlinkSync(systemTool(name), join(tools, name));
  writeFileSync(log, "");
  return { root, checkout, home, stubs, log, env: stubEnv(home, stubs, tools, log) };
}

function run(fix: Fixture) {
  return spawnSync(BASH, [join(fix.checkout, "scripts", "session.sh"), COMMAND], {
    cwd: fix.checkout,
    env: fix.env,
    encoding: "utf8",
  });
}

function addPnpm(stubs: string) {
  writeExec(join(stubs, "pnpm"), pnpmStub());
}

function npmInstallBody(extra = ""): string {
  return `#!/bin/bash
echo "npm $*" >> "$STUB_LOG"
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
echo "prefix:$prefix" >> "$STUB_LOG"
mkdir -p "$prefix/node_modules/.bin"
cat > "$prefix/node_modules/.bin/pnpm" << 'EOF'
${pnpmStub()}EOF
chmod +x "$prefix/node_modules/.bin/pnpm"
${extra}exit 0
`;
}

function addNpm(stubs: string, options: { fail?: boolean } = {}) {
  if (options.fail) {
    writeExec(join(stubs, "npm"), `#!/bin/bash
echo "npm $*" >> "$STUB_LOG"
echo "npm failed to install" >&2
exit 1
`);
    return;
  }
  writeExec(join(stubs, "npm"), npmInstallBody());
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
  const prefix = loggedPrefix(log);
  expect(prefix.startsWith(join(home, ".cache", "roofing-ops-mcp"))).toBe(true);
  expect(prefix.startsWith(checkout)).toBe(false);
}

function cacheDir(home: string) {
  return join(home, ".cache", "roofing-ops-mcp");
}

function cacheEntries(home: string): string[] {
  const cache = cacheDir(home);
  return existsSync(cache) ? readdirSync(cache) : [];
}

function destDir(home: string) {
  return join(cacheDir(home), `pnpm-${VERSION}`);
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

  it("refuses a damaged cache folder without calling npm or changing it", () => {
    const fix = fixture();
    addNpm(fix.stubs);
    const dest = destDir(fix.home);
    mkdirSync(join(dest, "node_modules"), { recursive: true });
    writeFileSync(join(dest, "marker.txt"), "keep-me\n");
    const before = readdirSync(dest).sort();
    const result = run(fix);
    expect(result.status).not.toBe(0);
    expect(calls(fix.log, "npm")).toEqual([]);
    expect(calls(fix.log, "pnpm")).toEqual([]);
    expect(result.stdout.trim()).toBe("");
    expect(result.stderr.trim()).toBe(`The pnpm in ${dest} does not run. Delete that folder and run this again.`);
    expect(readdirSync(dest).sort()).toEqual(before);
    expect(readFileSync(join(dest, "marker.txt"), "utf8")).toBe("keep-me\n");
  });

  it("keeps a destination another session published during npm install", () => {
    const fix = fixture();
    const dest = destDir(fix.home);
    writeExec(join(fix.stubs, "npm"), npmInstallBody(`mkdir -p "${dest}/node_modules/.bin"
cat > "${dest}/node_modules/.bin/pnpm" << 'EOF'
${pnpmStub()}EOF
chmod +x "${dest}/node_modules/.bin/pnpm"
echo "published-by-other-session" > "${dest}/marker.txt"
`));
    const result = run(fix);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(readFileSync(join(dest, "marker.txt"), "utf8")).toBe("published-by-other-session\n");
    expect(cacheEntries(fix.home)).toEqual([`pnpm-${VERSION}`]);
    expect(calls(fix.log, "pnpm").some((line) => line.includes(COMMAND))).toBe(true);
  });

  it("falls back to npm when the Corepack cache folder cannot be created", () => {
    const fix = fixture();
    addCorepack(fix.stubs, "ok");
    addNpm(fix.stubs);
    const blocker = join(fix.home, "not-a-dir");
    writeFileSync(blocker, "file\n");
    fix.env.COREPACK_HOME = join(blocker, "corepack");
    const result = run(fix);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stderr).not.toMatch(/mkdir/i);
    expectNpmFallback(fix.log, fix.checkout, fix.home);
    expect(calls(fix.log, "pnpm").some((line) => line.includes(COMMAND))).toBe(true);
  });

  it("removes its temporary folder when npm install is stopped", () => {
    const fix = fixture();
    writeExec(join(fix.stubs, "npm"), `#!/bin/bash
echo "npm $*" >> "$STUB_LOG"
prefix=""
prev=""
for arg in "$@"; do
  if [[ "$prev" == "--prefix" ]]; then prefix="$arg"; fi
  prev="$arg"
done
if [[ -z "$prefix" || ! -d "$prefix" ]]; then
  echo "npm stub needs an existing --prefix" >&2
  exit 1
fi
echo "prefix:$prefix" >> "$STUB_LOG"
kill -TERM "$PPID"
exit 0
`);
    const result = run(fix);
    expect(result.status).not.toBe(0);
    expect(calls(fix.log, "npm").length).toBeGreaterThan(0);
    expect(calls(fix.log, "pnpm")).toEqual([]);
    expect(cacheEntries(fix.home)).toEqual([]);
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
