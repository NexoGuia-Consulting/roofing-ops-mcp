import { loadConfig } from "../../src/config.js";
import { createDemoBackend } from "../../src/demo/index.js";

export const operations = [
  { action: "create_contact", tool: "jobnimbus_create_contact", read: "/contacts", write: "POST /api1/contacts",
    args: { first_name: "Nora", last_name: "Whitcomb" } },
  { action: "create_job", tool: "jobnimbus_create_job", read: "/jobs", write: "POST /api1/jobs",
    args: { contact_id: "contact-hartley", workflow: "Retail", address_line1: "7 Juniper Way", city: "Maple Hollow", state_text: "OH", zip: "00100" } },
  { action: "create_work_order", tool: "jobnimbus_create_work_order", read: "/v2/products", write: "POST /api1/v2/workorders",
    args: { job_id: "job-albright-larkspur", kind: "service_technician", note: "Inspect the vent.",
      items: [{ name: "Pipe boot", description: "Replace the cracked pipe boot" }] } },
  { action: "update_job", tool: "jobnimbus_update_job", read: "/jobs/job-hartley-birch", write: "PUT /api1/jobs/job-hartley-birch",
    args: { jnid: "job-hartley-birch", description: "Inspect the vent." } },
  { action: "update_contact", tool: "jobnimbus_update_job", read: "/jobs", write: "PUT /api1/contacts/contact-hartley",
    args: { jnid: "contact-hartley", last_name: "Whitford" } },
] as const;

/** Hold the first confirmation's GET response until both have read the same state. */
export function provider() {
  const config = loadConfig({ OPS_MCP_DEMO: "1" });
  const demo = createDemoBackend().serverParts(config).fetchImplementation;
  const writes: string[] = [];
  let path: string | undefined;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { release = resolve; });
  let arrivals = 0;
  const fetchMock: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (init?.method !== "GET") writes.push(`${init?.method} ${url.pathname}`);
    const response = await demo(input, init);
    if (init?.method === "GET" && path && url.pathname.endsWith(path)) {
      if (++arrivals === 2) {
        path = undefined;
        release();
      }
      await ready;
    }
    return response;
  };
  return { config, fetchMock, writes, overlap(read: string) { path = read; }, arrivals: () => arrivals };
}
