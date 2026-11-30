import { beforeEach, expect, it, vi } from "vitest";
import { loadMilestoneChatView, postMilestoneChatMessage, resolveMilestoneChatProject } from "@/lib/orchestration/task-chat-service";
import { GET, POST } from "./route";

vi.mock("@/lib/workbench/workbench-api-session", () => ({ resolveWorkbenchApiActor: vi.fn().mockResolvedValue({ userId: "user_1" }) }));
vi.mock("@/lib/orchestration/task-chat-service", () => ({
  resolveMilestoneChatProject: vi.fn(),
  loadMilestoneChatView: vi.fn(),
  postMilestoneChatMessage: vi.fn(),
}));
beforeEach(() => vi.clearAllMocks());

it("returns the milestone chat view", async () => {
  vi.mocked(resolveMilestoneChatProject).mockResolvedValue("project_1");
  vi.mocked(loadMilestoneChatView).mockResolvedValue({ roomId: "room_1", messages: [], unreadCount: 0, notifications: [], cursor: 0 } as never);
  const response = await GET(new Request("http://localhost/api/milestones/milestone_1/chat"), { params: Promise.resolve({ milestoneId: "milestone_1" }) });
  expect(response.status).toBe(200);
  expect(loadMilestoneChatView).toHaveBeenCalledWith(expect.objectContaining({
    actorUserId: "user_1", projectId: "project_1", milestoneId: "milestone_1",
  }));
});

it("posts a milestone message", async () => {
  vi.mocked(resolveMilestoneChatProject).mockResolvedValue("project_1");
  vi.mocked(postMilestoneChatMessage).mockResolvedValue({ messageId: "m1", sequence: 1, duplicate: false } as never);
  const response = await POST(new Request("http://localhost/api/milestones/milestone_1/chat", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ clientMessageId: "client_1", body: "里程碑同步" }),
  }), { params: Promise.resolve({ milestoneId: "milestone_1" }) });
  expect(response.status).toBe(201);
  expect(postMilestoneChatMessage).toHaveBeenCalledWith(expect.objectContaining({ milestoneId: "milestone_1", body: "里程碑同步" }));
});
