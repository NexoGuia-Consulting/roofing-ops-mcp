import { execFile, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const manifest = JSON.parse(readFileSync("package.json", "utf8"));
const workflow = readFileSync(".github/workflows/check.yml", "utf8")
  .split(/\r?\n/).filter(line => line.trim() && !line.trimStart().startsWith("#")).join("\n");

describe("required dependency audit", () => {
  it("runs the full gate unconditionally inside check after frozen install", () => {
    // Check the actual job, so a command moved to an optional job cannot satisfy this.
    const check = workflow.split("\njobs:\n  check:\n")[1]?.split(/\n\S|\n  \S/)[0];
    expect(check).toMatch(/    steps:\n/);
    expect(check).toMatch(/\n      - run: pnpm install --frozen-lockfile\n      - run: pnpm security:check\n      - run: pnpm verify$/);
    expect(workflow).not.toMatch(/continue-on-error|\bif:|\bshell:|\|\||ignore.registry.errors|npm_config_/i);
    expect(manifest.scripts["security:check"]).toBe("node scripts/security-check.mjs");
    const verify = manifest.scripts.verify.split(" && ");
    expect(verify).toContain("pnpm run check");
    expect(verify).toContain("pnpm run build");
    expect(verify).toContain("pnpm run smoke");
    expect(verify).toContain("pnpm run smoke:ops");
    expect(verify).toContain("pnpm run smoke:demo");
    expect(manifest.pnpm.auditConfig).toBeUndefined();
  });

  it("checks every main PR and push and audits daily without a commit", () => {
    expect(workflow).toContain("on:\n  push:\n    branches: [main]\n  pull_request:\n    branches: [main]\n  schedule:\n");
    expect(workflow).toMatch(/^  schedule:\n    - cron: "[0-5]?\d (?:[01]?\d|2[0-3]) \* \* \*"$/m);
    expect(workflow).not.toMatch(/paths(-ignore)?:|branches-ignore:/);
  });
});

type Finding = [
  scope: "direct" | "transitive" | "optional" | "production",
  severity: "critical" | "high" | "moderate" | "low",
];
type Fixture = Finding[] | "registry" | "network" | "malformed" | "incomplete" | "inconsistent";

// Use the pinned CLI and real lockfile against loopback only. Generate fictional
// findings only for paths actually submitted, independent of package versions.
async function audit(fixture: Fixture, args = ["security:check"]) {
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (fixture === "network") return req.socket.destroy();
    if (fixture === "registry") return res.writeHead(503).end("private registry detail");
    if (fixture === "malformed") return res.end("{");
    const tree = JSON.parse(body).dependencies["."].dependencies;
    const rolldown = tree.vite?.dependencies?.rolldown;
    const paths = {
      direct: tree.vite,
      transitive: tree["@cloudflare/vitest-plugin"]?.dependencies?.miniflare?.dependencies?.ws,
      optional: Object.keys(rolldown?.dependencies ?? {}).some(name => name.startsWith("@rolldown/binding-")),
      production: tree.zod,
    };
    const counts = { info: 0, low: 0, moderate: 0, high: 0, critical: 0 };
    const advisories = Object.fromEntries((Array.isArray(fixture) ? fixture : [])
      .filter(([scope]) => paths[scope])
      .map(([scope, severity], i) => {
        counts[severity]++;
        return [i, { module_name: `fixture-${scope}`, severity, github_advisory_id: `fixture-${i}` }];
      }));
    if (fixture === "inconsistent") counts.high++;
    const vulnerabilities = fixture === "incomplete" ? {} : counts;
    res.end(JSON.stringify({ advisories, muted: [], metadata: { vulnerabilities, totalDependencies: 10 } }));
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No test registry port");
    const env = {
      ...process.env, COREPACK_ENABLE_NETWORK: "0", npm_config_fetch_retries: "0",
      npm_config_fetch_retry_mintimeout: "1", npm_config_fetch_retry_maxtimeout: "5",
      npm_config_registry: `http://127.0.0.1:${address.port}/`, NO_PROXY: "127.0.0.1",
    };
    const result = await promisify(execFile)("pnpm", args, { env, timeout: 15000 })
      .then(result => ({ ...result, code: 0 }), error => {
        if (typeof error.code !== "number" || error.killed) throw error;
        return error;
      });
    return { code: result.code, output: result.stdout + result.stderr };
  } finally {
    server.close();
  }
}

describe("dependency audit against a simulated registry", () => {
  it("treats failure to start pnpm as inconclusive", () => {
    const result = spawnSync(process.execPath, ["scripts/security-check.mjs"], {
      encoding: "utf8", env: { ...process.env, PATH: "" },
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Audit inconclusive: execution error");
  });

  it("rejects a critical dev dependency even when the old production audit passes", async () => {
    const fixture: Finding[] = [["direct", "critical"]];
    const previous = await audit(fixture, ["audit", "--prod", "--audit-level", "high"]);
    expect(previous.code, previous.output).toBe(0);
    const full = await audit(fixture);
    expect(full.code, full.output).toBe(1);
    expect(full.output).toContain("critical fixture-direct");
  }, 30000);

  it("keeps a separate production diagnostic", async () => {
    const result = await audit([["direct", "critical"], ["production", "high"]], ["security:prod"]);
    expect(result.code, result.output).toBe(1);
    expect(result.output).toContain("high fixture-production");
    expect(result.output).toContain("high=1 critical=0");
  }, 20000);

  it.each<[string, Finding[], string]>([
    ["transitive dev", [["transitive", "high"]], "high fixture-transitive"],
    ["optional dev binding", [["optional", "high"]], "high fixture-optional"],
    ["production high", [["production", "high"]], "high fixture-production"],
    ["production critical", [["production", "critical"]], "critical fixture-production"],
    ["mixed", [["production", "low"], ["transitive", "high"], ["direct", "moderate"]], "high fixture-transitive"],
  ])("blocks %s", async (_, findings, message) => {
    const result = await audit(findings);
    expect(result.code, result.output).toBe(1);
    expect(result.output).toContain(message);
  }, 20000);

  it.each<[string, Finding[], string]>([
    ["clean", [], "high=0 critical=0"],
    ["lower severities", [["production", "low"], ["direct", "moderate"]], "low=1 moderate=1"],
  ])("reports and passes %s", async (_, findings, message) => {
    const result = await audit(findings);
    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain(message);
  }, 20000);

  it.each([
    ["registry", "registry error"], ["network", "network error"],
    ["malformed", "invalid response"], ["incomplete", "invalid response"], ["inconsistent", "invalid response"],
  ] as const)("fails closed on %s", async (fixture, message) => {
    const result = await audit(fixture);
    expect(result.code, result.output).toBe(2);
    expect(result.output).toContain(`Audit inconclusive: ${message}`);
    expect(result.output).not.toContain("private registry detail");
  }, 20000);
});
