import type { D1Migration } from "cloudflare:test";
import type { RemoteEnv } from "../../src/remote/env.js";

declare global {
  namespace Cloudflare {
    // Bindings of the Workers-runtime tests (vitest.workers.config.ts).
    interface Env extends RemoteEnv {
      TEST_MIGRATIONS: D1Migration[];
      /** An empty D1 database only tests/workers/migrations.test.ts uses. */
      MIGRATION_TEST_DB: D1Database;
      /** The private ES256 key (JWK, JSON) of the invented private_key_jwt CIMD app. */
      TEST_CIMD_SIGNING_JWK: string;
    }
  }
}
