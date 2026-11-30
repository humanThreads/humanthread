import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveWorkbenchApiActor } from "../../../../../lib/workbench/workbench-api-session";
import { listProjectEnvironmentSecrets } from "@humanthread/db";
import { GET, POST, PUT } from "./route";

vi.mock("../../../../../lib/workbench/workbench-api-session", () => ({ resolveWorkbenchApiActor: vi.fn() }));
vi.mock("@humanthread/db", () => ({ listProjectEnvironmentSecrets: vi.fn() }));

describe("project environment secret API", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(resolveWorkbenchApiActor).mockResolvedValue({ userId: "user_1", authKind: "web_session", webSessionId: "session_1" });
  });

  it("retires platform-managed credential writes and directs values to the local gateway", async () => {
    for (const call of [POST, PUT]) {
      const response = await call(new Request("http://localhost", {
        method: call === POST ? "POST" : "PUT",
        body: JSON.stringify({ name: "DATABASE_URL", value: "fixture-secret" }),
        headers: { "content-type": "application/json" },
      }), { params: Promise.resolve({ projectId: "project_1" }) });

      expect(response.status).toBe(410);
      await expect(response.json()).resolves.toMatchObject({
        ok: false,
        code: "legacy_worker_path_retired",
      });
    }
  });

  it("lists redacted metadata only", async () => {
    vi.mocked(listProjectEnvironmentSecrets).mockResolvedValue([{ id: "a".repeat(32), projectId: "project_1", name: "HT_GIT_TOKEN", fingerprint: "b".repeat(64), status: "configured", version: 1, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }]);
    const response = await GET(new Request("http://localhost"), { params: Promise.resolve({ projectId: "project_1" }) });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ result: [{ name: "HT_GIT_TOKEN", status: "configured" }] });
    expect(listProjectEnvironmentSecrets).toHaveBeenCalledWith({ projectId: "project_1", actorUserId: "user_1" });
  });

});
