import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  resolveWorkbenchApiActor: vi.fn(),
  readAuthorizedTuiPageInteraction: vi.fn(),
  fetchWorkerPageResource: vi.fn(),
}));

vi.mock("@/lib/workbench/workbench-api-session", () => ({
  resolveWorkbenchApiActor: mocks.resolveWorkbenchApiActor,
}));

vi.mock("@/lib/tui-page-interactions/page-interactions", () => ({
  readAuthorizedTuiPageInteraction: mocks.readAuthorizedTuiPageInteraction,
}));

vi.mock("@/lib/tui-page-interactions/worker-page-proxy", () => ({
  fetchWorkerPageResource: mocks.fetchWorkerPageResource,
}));

import { GET } from "./route";

const INTERACTION_ID = "a".repeat(32);

function context(...asset: string[]) {
  return { params: Promise.resolve({ interactionId: INTERACTION_ID, asset }) };
}

describe("GET /loop-interactions/:interactionId/*", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveWorkbenchApiActor.mockResolvedValue({ userId: "user_1" });
    mocks.readAuthorizedTuiPageInteraction.mockResolvedValue({
      interactionId: INTERACTION_ID,
      projectId: "project_1",
      title: "页面交互联调确认",
      status: "open",
      canSubmit: true,
      liveSessionId: "b".repeat(32),
      entryPath: "smoke/interaction.html",
    });
  });

  it("streams a Worker asset through the same authenticated proxy hop", async () => {
    mocks.fetchWorkerPageResource.mockResolvedValue({
      status: 200,
      contentType: "text/css; charset=utf-8",
      body: Buffer.from("body{color:#111}"),
    });

    const response = await GET(
      new Request(`http://localhost/loop-interactions/${INTERACTION_ID}/style.css`),
      context("style.css"),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/css");
    await expect(response.text()).resolves.toBe("body{color:#111}");
    // 页面壳已去掉：资源请求也必须带 entryPath，Worker 才知道登记的是哪一页。
    expect(mocks.fetchWorkerPageResource).toHaveBeenCalledWith(expect.objectContaining({
      path: "/style.css",
      interactionId: INTERACTION_ID,
      entryPath: "smoke/interaction.html",
    }));
  });

  it("never lets an asset path walk out of the interaction root", async () => {
    const response = await GET(
      new Request(`http://localhost/loop-interactions/${INTERACTION_ID}/%2e%2e/secret.html`),
      context("..", "secret.html"),
    );

    expect(response.status).toBe(404);
    expect(mocks.fetchWorkerPageResource).not.toHaveBeenCalled();
  });

  it("does not leak the existence of an interaction to a non-member", async () => {
    mocks.readAuthorizedTuiPageInteraction.mockResolvedValue(null);

    const response = await GET(
      new Request(`http://localhost/loop-interactions/${INTERACTION_ID}/style.css`),
      context("style.css"),
    );

    expect(response.status).toBe(404);
    expect(mocks.fetchWorkerPageResource).not.toHaveBeenCalled();
  });
});
