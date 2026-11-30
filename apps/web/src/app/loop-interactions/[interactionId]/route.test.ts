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
const context = { params: Promise.resolve({ interactionId: INTERACTION_ID }) };

function authorized(overrides: Record<string, unknown> = {}) {
  return {
    interactionId: INTERACTION_ID,
    projectId: "project_1",
    title: "页面交互联调确认",
    status: "open" as const,
    canSubmit: true,
    liveSessionId: "b".repeat(32),
    entryPath: "smoke/interaction.html",
    ...overrides,
  };
}

describe("GET /loop-interactions/:interactionId", () => {
  beforeEach(() => vi.clearAllMocks());

  it("sends an anonymous visitor to the login page and remembers the target", async () => {
    mocks.resolveWorkbenchApiActor.mockRejectedValue(new Error("no session"));

    const response = await GET(new Request(`http://localhost/loop-interactions/${INTERACTION_ID}`), context);

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(`http://localhost/login?next=%2Floop-interactions%2F${INTERACTION_ID}`);
    expect(mocks.fetchWorkerPageResource).not.toHaveBeenCalled();
  });

  it("treats a non-member exactly like a missing interaction", async () => {
    mocks.resolveWorkbenchApiActor.mockResolvedValue({ userId: "user_1" });
    mocks.readAuthorizedTuiPageInteraction.mockResolvedValue(null);

    const response = await GET(new Request(`http://localhost/loop-interactions/${INTERACTION_ID}`), context);

    expect(response.status).toBe(404);
  });

  it("serves the Worker page itself as the document, without a shell or iframe", async () => {
    mocks.resolveWorkbenchApiActor.mockResolvedValue({ userId: "user_1" });
    mocks.readAuthorizedTuiPageInteraction.mockResolvedValue(authorized());
    mocks.fetchWorkerPageResource.mockResolvedValue({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: Buffer.from("<!doctype html><html><head><title>页面交互联调确认</title></head><body><h1>请确认</h1></body></html>"),
    });

    const response = await GET(new Request(`http://localhost/loop-interactions/${INTERACTION_ID}`), context);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("cache-control")).toContain("no-store");
    const html = await response.text();
    expect(html).toContain("<h1>请确认</h1>");
    expect(html).toContain(`<base href="/loop-interactions/${INTERACTION_ID}/">`);
    expect(html).not.toContain("<iframe");
    expect(mocks.fetchWorkerPageResource).toHaveBeenCalledWith(expect.objectContaining({
      interactionId: INTERACTION_ID,
      liveSessionId: "b".repeat(32),
      path: "/smoke/interaction.html",
      entryPath: "smoke/interaction.html",
    }));
  });

  it("explains a temporary node outage instead of showing a blank page", async () => {
    mocks.resolveWorkbenchApiActor.mockResolvedValue({ userId: "user_1" });
    mocks.readAuthorizedTuiPageInteraction.mockResolvedValue(authorized());
    mocks.fetchWorkerPageResource.mockRejectedValue(Object.assign(new Error("offline"), { code: "worker_page_offline" }));

    const response = await GET(new Request(`http://localhost/loop-interactions/${INTERACTION_ID}`), context);

    expect(response.status).toBe(503);
    const html = await response.text();
    expect(html).toContain("执行节点暂时离线");
    // 页面刷新即重试，不需要用户自己去猜。
    expect(response.headers.get("retry-after")).toBeTruthy();
  });

  it("stops serving the Worker page once the interaction is terminal", async () => {
    mocks.resolveWorkbenchApiActor.mockResolvedValue({ userId: "user_1" });
    mocks.readAuthorizedTuiPageInteraction.mockResolvedValue(authorized({ status: "expired", canSubmit: false }));

    const response = await GET(new Request(`http://localhost/loop-interactions/${INTERACTION_ID}`), context);

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toContain("执行已失效");
    expect(mocks.fetchWorkerPageResource).not.toHaveBeenCalled();
  });
});
