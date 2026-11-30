import { beforeEach, describe, expect, it, vi } from "vitest";
import { createUserTask } from "@/lib/tasks/task-commands";
import { listTaskRelationCandidates } from "@/lib/tasks/task-relations";
import { DELETE, GET, POST } from "./route";

vi.mock("@/lib/workbench/workbench-api-session", () => ({
  resolveWorkbenchApiActor: vi.fn().mockResolvedValue({ userId: "user_session" }),
}));
vi.mock("@/lib/tasks/task-commands", () => ({ createUserTask: vi.fn() }));
vi.mock("@/lib/tasks/task-relations", () => ({
  listTaskRelationCandidates: vi.fn(),
  linkTaskRelation: vi.fn(),
  unlinkTaskRelation: vi.fn(),
  detachChildTask: vi.fn(),
}));
vi.mock("@humanthread/db", async (importOriginal) => ({
  ...await importOriginal<typeof import("@humanthread/db")>(),
  prisma: { task: { findUnique: vi.fn().mockResolvedValue({ spaceId: "space_1", projectId: "project_1" }) } },
}));

const context = { params: Promise.resolve({ taskId: "task_1" }) };

beforeEach(() => {
  vi.clearAllMocks();
});

describe("Task relations API", () => {
  it("searches linkable tasks for the current task", async () => {
    vi.mocked(listTaskRelationCandidates).mockResolvedValue([{ id: "task_2", shortId: "HT100002", title: "候选", statusCategory: "todo", project: { name: "humanthread" } }] as never);
    const response = await GET(new Request("http://localhost/api/tasks/task_1/relations?q=HT100", { headers: { accept: "application/json" } }), context);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, candidates: [expect.objectContaining({ shortId: "HT100002" })] });
    expect(listTaskRelationCandidates).toHaveBeenCalledWith({ userId: "user_session", taskId: "task_1", query: "HT100" });
  });

  it("creates a child task through the Task command layer with the parent project", async () => {
    vi.mocked(createUserTask).mockResolvedValue({ taskId: "task_child", shortId: "HT100003", version: 1 } as never);
    const response = await POST(new Request("http://localhost/api/tasks/task_1/relations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "create_child", commandId: "cmd_child", title: "拆分子任务" }),
    }), context);
    expect(response.status).toBe(201);
    expect(createUserTask).toHaveBeenCalledWith(expect.objectContaining({
      commandId: "cmd_child",
      payload: expect.objectContaining({ parentTaskId: "task_1", projectId: "project_1", title: "拆分子任务" }),
    }));
  });

  it("rejects child creation without a title before touching the command layer", async () => {
    const response = await POST(new Request("http://localhost/api/tasks/task_1/relations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "create_child", commandId: "cmd_child", title: "  " }),
    }), context);
    expect(response.status).toBe(400);
    expect(createUserTask).not.toHaveBeenCalled();
  });

  it("requires a dependency or child identifier when unlinking", async () => {
    const response = await DELETE(new Request("http://localhost/api/tasks/task_1/relations", { method: "DELETE" }), context);
    expect(response.status).toBe(400);
  });
});
