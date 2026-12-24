import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const RANGE = "^22.14.0 || >=24.0.0";
const DOCS = ["README.md", "docs/DEMO.md", "docs/REMOTE_DEPLOY.md", "CONTRIBUTING.md", "AGENTS.md"];

describe("Node versions in setup docs", () => {
  it("pins engines.node and names 22.14 without accepting Node 20", () => {
    const manifest = JSON.parse(readFileSync("package.json", "utf8"));
    expect(manifest.engines.node).toBe(RANGE);
    for (const path of DOCS) {
      const text = readFileSync(path, "utf8");
      expect(text, path).toContain("22.14");
      expect(text, path).not.toMatch(/Node(?:\.js)? 20/);
    }
  });
});

describe("CI setup job", () => {
  it("runs session.sh on the lowest supported Node without installing pnpm another way", () => {
    const workflow = readFileSync(".github/workflows/check.yml", "utf8");
    const setup = workflow.split("\n  setup:\n")[1] ?? "";
    expect(setup).not.toBe("");
    expect(workflow.indexOf("\n  check:\n")).toBeGreaterThan(-1);
    expect(workflow.indexOf("\n  setup:\n")).toBeGreaterThan(workflow.indexOf("\n  check:\n"));
    expect(setup).toContain("./scripts/session.sh build");
    expect(setup).toContain("./scripts/session.sh smoke:demo");
    expect(setup).not.toMatch(/pnpm\/action-setup|corepack enable|npm install[^\n]*pnpm|pnpm\/setup/);
    const versions = [...setup.matchAll(/"(\d+\.\d+\.\d+)"/g)].map((match) => match[1] ?? "");
    expect(versions.length).toBeGreaterThan(0);
    const lowest = [...versions].sort((a, b) => {
      const left = a.split(".").map(Number);
      const right = b.split(".").map(Number);
      return (left[0] ?? 0) - (right[0] ?? 0) || (left[1] ?? 0) - (right[1] ?? 0) || (left[2] ?? 0) - (right[2] ?? 0);
    })[0];
    const manifest = JSON.parse(readFileSync("package.json", "utf8"));
    const lowestEngine = String(manifest.engines.node).match(/\d+\.\d+\.\d+/)?.[0];
    expect(lowest).toBe(lowestEngine);
  });
});
