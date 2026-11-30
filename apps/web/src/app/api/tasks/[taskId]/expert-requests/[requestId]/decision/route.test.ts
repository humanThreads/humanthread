import { beforeEach, expect, it, vi } from "vitest";
import { decideExpertRequest } from "@/lib/orchestration/expert-collaboration-actions";
import { resolveTaskChatProject } from "@/lib/orchestration/task-chat-service";
import { POST } from "./route";

vi.mock("@/lib/workbench/workbench-api-session", () => ({ resolveWorkbenchApiActor: vi.fn().mockResolvedValue({ userId: "user_owner" }) }));
vi.mock("@/lib/orchestration/task-chat-service", () => ({ resolveTaskChatProject: vi.fn() }));
vi.mock("@/lib/orchestration/expert-collaboration-actions", () => ({ decideExpertRequest: vi.fn() }));
beforeEach(() => vi.clearAllMocks());

it("accepts an expert request for the signed user", async () => {
  vi.mocked(resolveTaskChatProject).mockResolvedValue("project_1");
  vi.mocked(decideExpertRequest).mockResolvedValue({ requestId: "a".repeat(32), status: "accepted", revision: 2 } as never);
  const response = await POST(new Request("http://localhost/api/tasks/task_1/expert-requests/req_1/decision", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ decision: "accepted", reason: "证据充分", expectedRevision: 1 }),
  }), { params: Promise.resolve({ taskId: "task_1", requestId: "req_1" }) });
  expect(response.status).toBe(200);
  expect(decideExpertRequest).toHaveBeenCalledWith(expect.objectContaining({
    actorUserId: "user_owner", projectId: "project_1", taskId: "task_1", requestId: "req_1",
    decision: "accepted", expectedRevision: 1,
  }));
});

it("rejects invalid decisions", async () => {
  const response = await POST(new Request("http://localhost/api/tasks/task_1/expert-requests/req_1/decision", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ decision: "unknown" }),
  }), { params: Promise.resolve({ taskId: "task_1", requestId: "req_1" }) });
  expect(response.status).toBe(400);
  expect(decideExpertRequest).not.toHaveBeenCalled();
});
