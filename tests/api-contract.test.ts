import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { JobNimbusClient } from "../src/jobnimbus/client.js";
import { SETTINGS } from "./support/settings-fixture.js";

const config = loadConfig({ JOBNIMBUS_API_KEY: "contract-test-placeholder" });

describe("documented /api1 HTTP 200 read contract", () => {
  it.each([201, 202, 203, 204, 205, 206])("rejects HTTP %i instead of accepting an apparent empty search", async (status) => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(
      status === 204 || status === 205 ? null : JSON.stringify({ count: 0, results: [] }),
      { status },
    ));
    await expect(new JobNimbusClient(config, fetchMock).searchJobs({ query: "Roof", field: "name" })).rejects.toMatchObject({ status });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("continues to accept a documented HTTP 200 empty search", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => new Response(JSON.stringify({ count: 0, results: [] }), { status: 200 }));
    expect(await new JobNimbusClient(config, fetchMock).searchJobs({ query: "Roof", field: "name" })).toMatchObject({ returned: 0, incomplete: false, total_matches: 0 });
  });

  it("rejects a non-200 job before requesting related context", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ jnid: "job-1" }), { status: 202 }));
    await expect(new JobNimbusClient(config, fetchMock).getJobContext({ jnid: "job-1" })).rejects.toMatchObject({ status: 202 });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("keeps a non-200 context section explicit without erasing successful sections", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api1/jobs/job-1") return new Response(JSON.stringify({ jnid: "job-1", primary: { id: "contact-1" } }));
      if (path === "/api1/contacts/contact-1") return new Response(JSON.stringify({ jnid: "contact-1", display_name: "Test Client" }));
      if (path === "/api1/activities") return new Response(JSON.stringify({ count: 0, activity: [] }), { status: 206 });
      if (path === "/api1/tasks") return new Response(JSON.stringify({ count: 0, results: [] }));
      throw new Error("Unexpected path");
    });
    const result = await new JobNimbusClient(config, fetchMock).getJobContext({ jnid: "job-1" });
    expect(result).toMatchObject({ partial: true, incomplete: true, client: { status: "ok" }, notes: { status: "error" }, pending_tasks: { status: "ok", returned: 0 } });
    expect(JSON.stringify(result.notes)).toContain("206");
    expect(result.notes).not.toHaveProperty("results");
  });

  it("applies the read contract to existing GET tools as well", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ jnid: "job-1" }), { status: 202 }));
    await expect(new JobNimbusClient(config, fetchMock).getJob("job-1")).rejects.toMatchObject({ status: 202 });
  });

  it.each([201, 202, 203, 204, 205, 206])("rejects write HTTP %i with an unconfirmed outcome (mock only)", async (status) => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify(SETTINGS)))
      .mockResolvedValue(new Response(status === 204 || status === 205 ? null : JSON.stringify({ jnid: "task-1" }), { status }));
    await expect(new JobNimbusClient(config, fetchMock).createTask({ title: "Test", dateStart: 1, recordTypeName: "Task" })).rejects.toMatchObject({ status, writeOutcomeUnknown: true });
    expect(fetchMock.mock.calls.map((call) => call[1]?.method)).toEqual(["GET", "POST"]);
  });
});
