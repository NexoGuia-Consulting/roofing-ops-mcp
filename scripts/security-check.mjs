import { spawnSync } from "node:child_process";
import { z } from "zod";

// pnpm 10 filters advisories and sets the exit code at the requested level.
// It retains all severity counts, but accepts even an empty counts object.
const count = z.int().nonnegative();
const report = z.object({
  metadata: z.object({
    totalDependencies: z.int().positive(),
    vulnerabilities: z.object({ info: count, low: count, moderate: count, high: count, critical: count }),
  }),
  muted: z.array(z.never()),
  advisories: z.record(z.string(), z.object({
    severity: z.enum(["high", "critical"]),
    module_name: z.string().regex(/^[@a-zA-Z0-9._/-]+$/),
    github_advisory_id: z.string().regex(/^[a-zA-Z0-9-]+$/),
  })),
});

function inconclusive(reason) {
  console.error(`Audit inconclusive: ${reason}`);
  return 2;
}

// Never forward a registry response body, raw error message or stack to CI.
function failureKind({ code, message }) {
  if (["ERR_PNPM_AUDIT_BAD_RESPONSE", "ERR_PNPM_AUDIT_ENDPOINT_NOT_EXISTS"].includes(code)) return "registry error";
  if (/^(E(CONN|HOST|NET|PIPE|AI_|TIMEDOUT|NOTFOUND)|ERR_TLS|CERT_)/.test(code) ||
      /request to .* failed/i.test(message)) return "network error";
  if (/JSON|vulnerabilities|Cannot convert undefined or null to object|reading 'metadata'/.test(message)) return "invalid response";
  return "execution error";
}

function check() {
  const args = ["audit", "--json", "--audit-level", "high"];
  if (process.argv[2] === "--prod") args.push("--prod");
  const result = spawnSync("pnpm", args, { encoding: "utf8", timeout: 180000, maxBuffer: 8 * 1024 * 1024 });
  if (result.error || ![0, 1].includes(result.status)) return inconclusive("execution error");

  let data;
  try {
    data = JSON.parse(result.stdout);
  } catch {
    return inconclusive(result.status === 0 ? "invalid response" : "execution error");
  }
  if (data?.error) return inconclusive(failureKind(data.error));
  const parsed = report.safeParse(data);
  if (!parsed.success) return inconclusive("invalid response");

  const { low, moderate, high, critical } = parsed.data.metadata.vulnerabilities;
  const findings = Object.values(parsed.data.advisories);
  if (findings.filter(a => a.severity === "high").length !== high ||
      findings.filter(a => a.severity === "critical").length !== critical) {
    return inconclusive("invalid response");
  }
  if (result.status !== (findings.length ? 1 : 0)) return inconclusive("execution error");

  console.log(`Audit completed: low=${low} moderate=${moderate} high=${high} critical=${critical}`);
  for (const advisory of findings) {
    console.error(`${advisory.severity} ${advisory.module_name} ${advisory.github_advisory_id}`);
  }
  return result.status;
}

process.exitCode = check();
