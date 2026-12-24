import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const RANGE = "^22.12.0 || >=24.0.0";
const DOCS = ["README.md", "docs/DEMO.md", "docs/REMOTE_DEPLOY.md", "CONTRIBUTING.md"];

describe("Node versions in setup docs", () => {
  it("pins engines.node and names 22.12 without accepting Node 20", () => {
    const manifest = JSON.parse(readFileSync("package.json", "utf8"));
    expect(manifest.engines.node).toBe(RANGE);
    for (const path of DOCS) {
      const text = readFileSync(path, "utf8");
      expect(text, path).toContain("22.12");
      expect(text, path).not.toMatch(/Node(?:\.js)? 20/);
    }
  });
});
