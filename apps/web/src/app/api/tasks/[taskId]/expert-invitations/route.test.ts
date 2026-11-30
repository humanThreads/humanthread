import { beforeEach, expect, it, vi } from "vitest";
import { resolveTaskChatProject } from "@/lib/orchestration/task-chat-service";
import { inviteExpertToTask } from "@/lib/orchestration/expert-collaboration-actions";
import { POST } from "./route";

vi.mock("@/lib/workbench/workbench-api-session", () => ({ resolveWorkbenchApiActor: vi.fn().mockResolvedValue({ userId: "user_owner" }) }));
vi.mock("@/lib/orchestration/task-chat-service", () => ({ resolveTaskChatProject: vi.fn() }));
vi.mock("@/lib/orchestration/expert-collaboration-actions", () => ({ inviteExpertToTask: vi.fn() }));
beforeEach(() => vi.clearAllMocks());

it("invites a ready expert for the signed user", async () => {
  vi.mocked(resolveTaskChatProject).mockResolvedValue("project_1");
  vi.mocked(inviteExpertToTask).mockResolvedValue({ requestId: "a".repeat(32), attemptId: "b".repeat(32) } as never);
  const response = await POST(new Request("http://localhost/api/tasks/task_1/expert-invitations", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ capabilityId: "c".repeat(32), capabilityVersionId: "d".repeat(32), objective: "分析首屏失败率", clientCommandId: "cmd-1" }),
  }), { params: Promise.resolve({ taskId: "task_1" }) });
  expect(response.status).toBe(201);
  expect(inviteExpertToTask).toHaveBeenCalledWith(expect.objectContaining({
    actorUserId: "user_owner", projectId: "project_1", taskId: "task_1", capabilityId: "c".repeat(32),
  }));
});

it("rejects invalid invitation payloads", async () => {
  const response = await POST(new Request("http://localhost/api/tasks/task_1/expert-invitations", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ capabilityId: "short" }),
  }), { params: Promise.resolve({ taskId: "task_1" }) });
  expect(response.status).toBe(400);
  expect(inviteExpertToTask).not.toHaveBeenCalled();
});
