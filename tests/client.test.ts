import { describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/config.js";
import { JobNimbusClient } from "../src/jobnimbus/client.js";
import { JobNimbusApiError } from "../src/jobnimbus/errors.js";
import { READONLY_TOOLS } from "../src/mcp/permissions.js";
import { SETTINGS } from "./support/settings-fixture.js";

/** Answers GET account/settings and a job read; any other request gets `write`. */
function routed(write: unknown, job: unknown = { jnid: "job-1", record_type: 1, record_type_name: "Retail", status_name: "Lead" }) {
  return vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    const path = new URL(String(url)).pathname;
    if ((init?.method ?? "GET") === "GET" && path.endsWith("/account/settings")) return new Response(JSON.stringify(SETTINGS));
    if ((init?.method ?? "GET") === "GET" && path.endsWith("/jobs/job-1")) return new Response(JSON.stringify(job));
    return new Response(JSON.stringify(write), { status: 200 });
  });
}
const writeCall = (fetchMock: ReturnType<typeof routed>) => fetchMock.mock.calls.find(([, init]) => init?.method === "POST" || init?.method === "PUT")!;

const config: AppConfig = {
  jobNimbusApiKey: "unit-test-key",
  jobNimbusBaseUrl: "https://app.jobnimbus.com/api1",
  requestTimeoutMs: 1_000,
  maxResponseBytes: 16_384,
  maxPageSize: 100,
  permissionProfile: "readonly",
  allowedTools: [...READONLY_TOOLS],
  allowlistOverride: false,
};

describe("JobNimbusClient", () => {
  it("uses GET, a Bearer credential, and no redirects", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ jnid: "job-1" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const client = new JobNimbusClient(config, fetchMock);

    await client.getJob("job-1");

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe("https://app.jobnimbus.com/api1/jobs/job-1");
    expect(init?.method).toBe("GET");
    expect(new Headers(init?.headers).get("Authorization")).toBe(
      "Bearer unit-test-key",
    );
    expect(init?.redirect).toBe("manual");
  });

  it("encodes only valid record IDs", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ jnid: "abc-123" }), { status: 200 }),
    );
    const client = new JobNimbusClient(config, fetchMock);

    await client.getContact("abc-123");
    expect(String(fetchMock.mock.calls[0]![0])).toBe(
      "https://app.jobnimbus.com/api1/contacts/abc-123",
    );

    await expect(client.getContact("../jobs")).rejects.toBeInstanceOf(
      JobNimbusApiError,
    );
  });

  it("does not include upstream response bodies in authorization errors", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response("sensitive diagnostic body", { status: 403 }),
    );
    const client = new JobNimbusClient(config, fetchMock);

    try {
      await client.getJob("abc");
      throw new Error("Expected request to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(JobNimbusApiError);
      expect(String(error)).not.toContain("sensitive diagnostic body");
    }
  });

  it("enforces the response-size limit", async () => {
    const smallConfig = { ...config, maxResponseBytes: 16 };
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ data: "x".repeat(100) }), { status: 200 }),
    );
    const client = new JobNimbusClient(smallConfig, fetchMock);

    await expect(client.getTask("abc")).rejects.toThrow("safety limit");
  });

  it("POSTs create task payloads with required fields", async () => {
    const fetchMock = routed({ jnid: "task-1", title: "Follow up" });
    const client = new JobNimbusClient(config, fetchMock);

    await client.createTask({
      title: "Follow up",
      dateStart: 1_460_131_200,
      recordTypeName: "appointment",
      relatedId: "job-1",
    });

    const [url, init] = writeCall(fetchMock);
    expect(String(url)).toBe("https://app.jobnimbus.com/api1/tasks");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({
      title: "Follow up",
      date_start: 1_460_131_200,
      record_type_name: "Appointment",
      related: [{ id: "job-1" }],
    });
  });

  it("PUTs job status updates", async () => {
    const fetchMock = routed({ jnid: "job-1", status_name: "Job Scheduled" });
    const client = new JobNimbusClient(config, fetchMock);

    await client.updateJobStatus({
      jnid: "job-1",
      statusName: "job scheduled",
    });

    const [url, init] = writeCall(fetchMock);
    expect(String(url)).toBe("https://app.jobnimbus.com/api1/jobs/job-1");
    expect(init?.method).toBe("PUT");
    expect(JSON.parse(String(init?.body))).toEqual({
      status_name: "Job Scheduled",
    });
  });

  it("POSTs notes against /activities with Note record type and primary.id", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ jnid: "note-1", note: "Called customer" }), {
        status: 200,
      }),
    );
    const client = new JobNimbusClient(config, fetchMock);

    await client.createNote({
      note: "Called customer",
      primaryId: "job-9",
    });

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe("https://app.jobnimbus.com/api1/activities");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({
      note: "Called customer",
      record_type_name: "Note",
      primary: { id: "job-9" },
    });
  });

  it("POSTs optional owners when createNote receives ownerIds", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          jnid: "note-2",
          note: "Tagged note",
          owners: [{ id: "api-key-user" }],
        }),
        { status: 200 },
      ),
    );
    const client = new JobNimbusClient(config, fetchMock);

    await client.createNote({
      note: "Tagged note",
      primaryId: "job-9",
      ownerIds: ["user-dale"],
    });

    const [, init] = fetchMock.mock.calls[0]!;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(init?.body))).toEqual({
      note: "Tagged note",
      record_type_name: "Note",
      primary: { id: "job-9" },
      owners: [{ id: "user-dale" }],
    });
  });

  it("PUTs is_active=false when deactivating a task", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ jnid: "task-9", is_active: false }), {
        status: 200,
      }),
    );
    const client = new JobNimbusClient(config, fetchMock);

    await client.deactivateTask("task-9");

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe("https://app.jobnimbus.com/api1/tasks/task-9");
    expect(init?.method).toBe("PUT");
    expect(JSON.parse(String(init?.body))).toEqual({ is_active: false });
  });

  it("aborts when response headers arrive but the body stalls past the timeout", async () => {
    const stallConfig = { ...config, requestTimeoutMs: 50 };
    const stalledBody = new ReadableStream<Uint8Array>({
      start() {
        // Intentionally never enqueue or close — body read hangs.
      },
    });
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(stalledBody, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const client = new JobNimbusClient(stallConfig, fetchMock);

    await expect(client.getContact("abc")).rejects.toMatchObject({
      name: "AbortError",
    });
  });
});
