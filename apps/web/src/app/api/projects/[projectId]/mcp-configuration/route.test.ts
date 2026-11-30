import { beforeEach, describe, expect, it, vi } from "vitest";
import { assertCanReadProject, assertCanWriteProject, listProjectEnvironmentSecrets, prisma } from "@humanthread/db";
import { resolveWorkbenchApiActor } from "../../../../../lib/workbench/workbench-api-session";
import { GET, PATCH } from "./route";

vi.mock("../../../../../lib/workbench/workbench-api-session", () => ({ resolveWorkbenchApiActor: vi.fn() }));
vi.mock("@humanthread/db", () => ({
  assertCanReadProject: vi.fn(),
  assertCanWriteProject: vi.fn(),
  listProjectEnvironmentSecrets: vi.fn(),
  prisma: { project: { findUnique: vi.fn(), updateMany: vi.fn() } },
}));

const configuration = {
  schemaVersion: 1,
  servers: [{
    id: "a".repeat(32),
    name: "lens",
    enabled: true,
    transport: "streamable_http",
    url: "http://lens.internal/mcp",
    authMode: "bearer",
    bearerTokenRef: "HT_MCP_LENS_TOKEN",
    headers: [],
    startupTimeoutSec: 30,
    toolTimeoutSec: 300,
    enabledTools: [],
    disabledTools: [],
  }],
};

describe("project MCP configuration API", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(resolveWorkbenchApiActor).mockResolvedValue({ userId: "user_1", authKind: "web_session", webSessionId: "session_1" });
    vi.mocked(assertCanReadProject).mockResolvedValue(undefined as never);
    vi.mocked(assertCanWriteProject).mockResolvedValue(undefined as never);
  });

  function patchRequest(body: unknown) {
    return new Request("http://localhost/api/projects/project_1/mcp-configuration", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  it("returns the configuration with credential status only", async () => {
    vi.mocked(prisma.project.findUnique).mockResolvedValue({ mcpConfiguration: configuration } as never);
    vi.mocked(listProjectEnvironmentSecrets).mockResolvedValue([
      { id: "b".repeat(32), projectId: "project_1", name: "HT_MCP_LENS_TOKEN", fingerprint: "c".repeat(64), status: "configured", version: 1, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
    ]);
    const response = await GET(new Request("http://localhost"), { params: Promise.resolve({ projectId: "project_1" }) });
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.result.configuration.servers[0].name).toBe("lens");
    expect(body.result.secrets).toEqual([{ name: "HT_MCP_LENS_TOKEN", status: "configured" }]);
    expect(JSON.stringify(body)).not.toContain("encryptedValue");
    expect(JSON.stringify(body)).not.toContain("fingerprint");
  });

  it("marks a referenced credential as missing and reports unparseable stored data", async () => {
    vi.mocked(prisma.project.findUnique).mockResolvedValue({ mcpConfiguration: { schemaVersion: 2 } } as never);
    vi.mocked(listProjectEnvironmentSecrets).mockResolvedValue([]);
    const response = await GET(new Request("http://localhost"), { params: Promise.resolve({ projectId: "project_1" }) });
    await expect(response.json()).resolves.toMatchObject({ ok: true, result: { configuration: null, configurationInvalid: true, secrets: [] } });
  });

  it("persists a normalized configuration with the project version lock", async () => {
    vi.mocked(prisma.project.updateMany).mockResolvedValue({ count: 1 } as never);
    const response = await PATCH(patchRequest({ expectedVersion: 7, configuration: { schemaVersion: 1, servers: [] } }), { params: Promise.resolve({ projectId: "project_1" }) });
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body).toMatchObject({ ok: true, result: { projectId: "project_1", version: 8 } });
    expect(vi.mocked(assertCanWriteProject)).toHaveBeenCalledWith({ userId: "user_1", projectId: "project_1" });
    expect(vi.mocked(prisma.project.updateMany)).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "project_1", version: 7 },
      data: expect.objectContaining({ version: { increment: 1 } }),
    }));
  });

  it("returns a JSON version conflict instead of an empty response", async () => {
    vi.mocked(prisma.project.updateMany).mockResolvedValue({ count: 0 } as never);
    const response = await PATCH(patchRequest({ expectedVersion: 7, configuration: { schemaVersion: 1, servers: [] } }), { params: Promise.resolve({ projectId: "project_1" }) });
    const body = await response.json();
    expect(response.status).toBe(409);
    expect(body).toMatchObject({ ok: false, code: "version_conflict" });
  });

  it("rejects an invalid payload with a JSON validation error", async () => {
    const response = await PATCH(patchRequest({ expectedVersion: 0, configuration: { schemaVersion: 1, servers: [] } }), { params: Promise.resolve({ projectId: "project_1" }) });
    const body = await response.json();
    expect(response.status).toBe(400);
    expect(body.ok).toBe(false);
    expect(vi.mocked(prisma.project.updateMany)).not.toHaveBeenCalled();
  });
});
