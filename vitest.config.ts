import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    setupFiles: ["tests/support/setup.ts"],
    // tests/workers/ runs inside the Workers runtime: `pnpm test:workers` (vitest.workers.config.ts).
    exclude: [...configDefaults.exclude, "tests/workers/**"],
  },
});
