import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..");
const DEMO = join(ROOT, "docs/DEMO.md");
const HEADING = "## Three-minute walkthrough";

function walkthroughSection(markdown: string): string {
  const start = markdown.indexOf(`\n${HEADING}\n`);
  const fromStart = markdown.startsWith(`${HEADING}\n`) ? 0 : start === -1 ? -1 : start + 1;
  if (fromStart === -1) {
    throw new Error(`docs/DEMO.md is missing the section heading "${HEADING}"`);
  }
  const rest = markdown.slice(fromStart + HEADING.length);
  const next = rest.search(/\n## /);
  return next === -1 ? rest : rest.slice(0, next);
}

function expectedOutput(section: string): string {
  const match = section.match(/```text\n([\s\S]*?)```/);
  if (!match) {
    throw new Error(`docs/DEMO.md section "${HEADING}" is missing a \`\`\`text expected-output block`);
  }
  return match[1]!;
}

function runWalkthrough(): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "scripts/demo-walkthrough.mjs"], {
      cwd: ROOT,
      env: { ...process.env, OPS_MCP_VALIDATION_ENTRY: "src/index.ts" },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("demo walkthrough", () => {
  it("prints the DEMO.md transcript from source, offline, without dist/", async () => {
    const markdown = readFileSync(DEMO, "utf8");
    const expected = expectedOutput(walkthroughSection(markdown));
    const result = await runWalkthrough();
    expect(result.code, result.stderr || result.stdout).toBe(0);
    expect(result.stdout).toBe(expected);
  }, 30_000);

  it("names commands that exist: the pnpm script, the test files and each -t filter", () => {
    const markdown = readFileSync(DEMO, "utf8");
    const section = walkthroughSection(markdown);
    const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    expect(manifest.scripts?.["demo:walkthrough"]).toBe("node scripts/demo-walkthrough.mjs");
    expect(section).toContain("pnpm --silent demo:walkthrough");

    const commands = [...section.matchAll(/```bash\n([\s\S]*?)```/g)]
      .flatMap((match) => match[1]!.split("\n").map((line) => line.trim()).filter(Boolean));
    const vitest = commands.filter((command) => command.includes("vitest run"));
    expect(vitest).toHaveLength(2);
    for (const command of vitest) {
      const file = command.match(/tests\/[\w./-]+\.test\.ts/)?.[0];
      expect(file, `no test file in ${command}`).toBeTruthy();
      expect(existsSync(join(ROOT, file!)), `${file} is missing`).toBe(true);
      const filter = command.match(/-t "([^"]+)"/)?.[1];
      expect(filter, `no -t filter in ${command}`).toBeTruthy();
      const source = readFileSync(join(ROOT, file!), "utf8");
      expect(source.includes(filter!), `${file} has no test title matching ${filter}`).toBe(true);
    }
  });
});
