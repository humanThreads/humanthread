import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";
import { resolveWorkbenchSession } from "../../../../lib/workbench/workbench-session";
import { getWorkbenchCompanyFilters } from "../../../../lib/workbench/workbench-companies";
import { getWorkbenchOverview } from "../../../../lib/workbench/workbench-overview";
import { listAccessibleProjectDocuments } from "../../../../lib/workbench/workbench-documents";
import { markAccessibleLoopNotificationIntentsRead } from "../../../../lib/workbench/workbench-notifications";
import { markWorkbenchNotificationsRead } from "../../../../lib/workbench/workbench-notification-state";

vi.mock("../../../../lib/workbench/workbench-session", () => ({ resolveWorkbenchSession: vi.fn() }));
vi.mock("../../../../lib/workbench/workbench-companies", () => ({ getWorkbenchCompanyFilters: vi.fn() }));
vi.mock("../../../../lib/workbench/workbench-overview", () => ({ getWorkbenchOverview: vi.fn() }));
vi.mock("../../../../lib/workbench/workbench-documents", () => ({ listAccessibleProjectDocuments: vi.fn() }));
vi.mock("../../../../lib/workbench/workbench-notifications", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../../lib/workbench/workbench-notifications")>(),
  markAccessibleLoopNotificationIntentsRead: vi.fn(),
  listAccessibleLoopNotificationIntents: vi.fn().mockResolvedValue([]),
}));
vi.mock("../../../../lib/workbench/workbench-notification-state", () => ({ markWorkbenchNotificationsRead: vi.fn() }));

describe("POST /api/notifications/read-all", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(resolveWorkbenchSession).mockResolvedValue({
      context: { userId: "user_owner", teamId: "team_1" },
      loginEmail: "owner@example.com",
    } as never);
    vi.mocked(getWorkbenchCompanyFilters).mockResolvedValue([
      { key: "all", label: "全部", companyId: null, ownerType: null },
    ] as never);
    vi.mocked(getWorkbenchOverview).mockResolvedValue({
      currentTask: {
        task: { id: "task_1", status: "active", title: "任务" },
        project: { id: "project_1", name: "项目" },
        workflow: { id: "workflow_1", title: "流程" },
      },
      timeline: { workflow: null, events: [{ id: "event_1", workflowInstanceId: "workflow_1", type: "task_blocked", message: "阻塞", payload: {}, createdAt: new Date(), task: { id: "task_1", title: "任务", status: "blocked", stepTemplateId: "step_1" } }] },
    } as never);
    vi.mocked(listAccessibleProjectDocuments).mockResolvedValue([
      { id: "doc_1", projectId: "project_1", projectName: "项目", title: "文档", path: "a.md", version: 1, updatedAt: new Date() },
    ] as never);
    vi.mocked(markWorkbenchNotificationsRead).mockResolvedValue(3);
    vi.mocked(markAccessibleLoopNotificationIntentsRead).mockResolvedValue(2);
  });

  it("marks workbench and Loop notifications read for the selected space", async () => {
    const response = await POST(new Request("http://localhost/api/notifications/read-all", { method: "POST" }));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, result: { markedWorkbench: 3, markedLoops: 2 } });
    expect(markWorkbenchNotificationsRead).toHaveBeenCalledWith({
      userId: "user_owner",
      notificationIds: expect.arrayContaining(["task:task_1", "event:event_1", "document:doc_1"]),
    });
    expect(markAccessibleLoopNotificationIntentsRead).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user_owner" }),
    );
  });

  it("rejects anonymous callers without marking anything", async () => {
    vi.mocked(resolveWorkbenchSession).mockResolvedValue({ context: {}, loginEmail: null } as never);

    const response = await POST(new Request("http://localhost/api/notifications/read-all", { method: "POST" }));

    expect(response.status).toBe(401);
    expect(markWorkbenchNotificationsRead).not.toHaveBeenCalled();
    expect(markAccessibleLoopNotificationIntentsRead).not.toHaveBeenCalled();
  });

  it("marks only the notifications the page renders, not every accessible document", async () => {
    // The feed shows the five most recent documents, but the accessible set can
    // hold hundreds. Marking all of them read would consume notifications the
    // user never saw.
    const now = new Date();
    vi.mocked(listAccessibleProjectDocuments).mockResolvedValue(
      Array.from({ length: 9 }, (_, index) => ({
        id: `doc_${index + 1}`,
        projectId: "project_1",
        projectName: "项目",
        title: `文档 ${index + 1}`,
        path: `doc-${index + 1}.md`,
        version: 1,
        updatedAt: new Date(now.getTime() - index * 60_000),
      })) as never,
    );

    await POST(new Request("http://localhost/api/notifications/read-all", { method: "POST" }));

    const call = vi.mocked(markWorkbenchNotificationsRead).mock.calls[0]?.[0] as unknown as { notificationIds: string[] };
    const documentIds = call.notificationIds.filter((id) => id.startsWith("document:"));
    expect(documentIds).toEqual([
      "document:doc_1",
      "document:doc_2",
      "document:doc_3",
      "document:doc_4",
      "document:doc_5",
    ]);
    expect(call.notificationIds).toEqual(expect.arrayContaining(["task:task_1", "event:event_1"]));
  });

  it("scopes the mutation to the selected company space", async () => {
    vi.mocked(getWorkbenchCompanyFilters).mockResolvedValue([
      { key: "all", label: "全部", companyId: null, ownerType: null },
      { key: "company:company_1", label: "Gelsang", companyId: "company_1", ownerType: "company" },
    ] as never);

    await POST(new Request("http://localhost/api/notifications/read-all", {
      method: "POST",
      headers: { cookie: "ht_workbench_space=company%3Acompany_1" },
    }));

    expect(markAccessibleLoopNotificationIntentsRead).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user_owner", companyId: "company_1", ownerType: "company" }),
    );
  });
});
