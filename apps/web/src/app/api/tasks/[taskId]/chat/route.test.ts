import { beforeEach, expect, it, vi } from "vitest";
import { loadTaskChatView, postTaskChatMessage, resolveTaskChatProject } from "@/lib/orchestration/task-chat-service";
import { GET, POST } from "./route";

vi.mock("@/lib/workbench/workbench-api-session", () => ({ resolveWorkbenchApiActor: vi.fn().mockResolvedValue({ userId: "user_session" }) }));
vi.mock("@/lib/orchestration/task-chat-service", () => ({
  resolveTaskChatProject: vi.fn(),
  loadTaskChatView: vi.fn(),
  postTaskChatMessage: vi.fn(),
}));

beforeEach(() => vi.clearAllMocks());

it("returns the task chat view for the signed user", async () => {
  vi.mocked(resolveTaskChatProject).mockResolvedValue("project_1");
  vi.mocked(loadTaskChatView).mockResolvedValue({ roomId: "room_1", messages: [], unreadCount: 0, notifications: [], cursor: 0 } as never);
  const response = await GET(new Request("http://localhost/api/tasks/task_1/chat"), { params: Promise.resolve({ taskId: "task_1" }) });
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body).toMatchObject({ ok: true, view: { roomId: "room_1" } });
  expect(loadTaskChatView).toHaveBeenCalledWith(expect.objectContaining({
    actorUserId: "user_session", projectId: "project_1", taskId: "task_1",
  }));
  expect([...(vi.mocked(loadTaskChatView).mock.calls.at(-1)![0].visibleRoomIds)]).toHaveLength(1);
});

it("posts a message with the task project and signed user", async () => {
  vi.mocked(resolveTaskChatProject).mockResolvedValue("project_1");
  vi.mocked(postTaskChatMessage).mockResolvedValue({ messageId: "message_1", sequence: 1, duplicate: false } as never);
  const response = await POST(new Request("http://localhost/api/tasks/task_1/chat", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ clientMessageId: "client_1", body: "你好", mentionedUserIds: ["user_2"] }),
  }), { params: Promise.resolve({ taskId: "task_1" }) });
  expect(response.status).toBe(201);
  expect(postTaskChatMessage).toHaveBeenCalledWith(expect.objectContaining({
    actorUserId: "user_session", projectId: "project_1", taskId: "task_1",
    clientMessageId: "client_1", body: "你好", mentionedUserIds: ["user_2"],
  }));
});

it("rejects invalid message payloads", async () => {
  vi.mocked(resolveTaskChatProject).mockResolvedValue("project_1");
  const response = await POST(new Request("http://localhost/api/tasks/task_1/chat", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ body: "" }),
  }), { params: Promise.resolve({ taskId: "task_1" }) });
  expect(response.status).toBe(400);
  expect(postTaskChatMessage).not.toHaveBeenCalled();
});
