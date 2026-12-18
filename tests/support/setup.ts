import { beforeEach } from "vitest";
import { clearSharedSettingsCaches } from "../../src/jobnimbus/settings.js";
import { clearSharedJobIndexes } from "../../src/jobnimbus/search-jobs.js";

// The settings cache and the active-job index are shared per JobNimbus account
// in a process; start each test empty.
beforeEach(() => {
  clearSharedSettingsCaches();
  clearSharedJobIndexes();
});
