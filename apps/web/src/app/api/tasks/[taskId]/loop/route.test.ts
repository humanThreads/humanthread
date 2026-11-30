import { beforeEach, describe, expect, it, vi } from "vitest";
import { startTaskLoop } from "@/lib/orchestration/loop-trigger-commands";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";
import { POST } from "./route";

vi.mock("@humanthread/db", () => ({
  assertCanDispatchTaskAgent: vi.fn(),
  invalidateLoopRunAgentLeases: vi.fn(),
  prisma: { approvalRequest: { count: vi.fn() }, loopRun: { findFirst: vi.fn() } },
}));
vi.mock("@/lib/orchestration/loop-commands", () => ({ transitionLoopCommand: vi.fn() }));
vi.mock("@/lib/orchestration/loop-trigger-commands", () => ({ startTaskLoop: vi.fn() }));
vi.mock("@/lib/workbench/workbench-api-session", () => ({ resolveWorkbenchApiActor: vi.fn() }));

const context = { params: Promise.resolve({ taskId: "task_1" }) };

describe("POST /api/tasks/:taskId/loop", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(resolveWorkbenchApiActor).mockResolvedValue({ userId: "user_session", authKind: "web_session", webSessionId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" });
  });

  it("starts a new Task LoopRun for the signed actor", async () => {
    vi.mocked(startTaskLoop).mockResolvedValue({ id: "loop_run_task_1", engineKind: "graph_v1" });
    const response = await POST(new Request("http://localhost/api/tasks/task_1/loop", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        command: "start",
        commandId: "task_start_1",
        bindingId: "binding_fast",
        executionTarget: { type: "linux_worker_pool", workerPoolId: "a".repeat(32) },
      }),
    }), context);

    expect(response.status).toBe(201);
    expect(startTaskLoop).toHaveBeenCalledWith({
      actorUserId: "user_session",
      taskId: "task_1",
      commandId: "task_start_1",
      bindingId: "binding_fast",
      executionTarget: { type: "linux_worker_pool", workerPoolId: "a".repeat(32) },
    });
    await expect(response.json()).resolves.toEqual({
      ok: true,
      result: { id: "loop_run_task_1", engineKind: "graph_v1" },
    });
  });

  it("passes the managed execution gateway target to the shared Task Loop entry point", async () => {
    vi.mocked(startTaskLoop).mockResolvedValue({ id: "loop_run_gateway", engineKind: "graph_v1" });
    const response = await POST(new Request("http://localhost/api/tasks/task_1/loop", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        command: "start",
        commandId: "task_start_gateway",
        bindingId: "binding_fast",
        executionTarget: { type: "execution_gateway" },
      }),
    }), context);

    expect(response.status).toBe(201);
    expect(startTaskLoop).toHaveBeenCalledWith(expect.objectContaining({
      taskId: "task_1",
      bindingId: "binding_fast",
      executionTarget: { type: "execution_gateway" },
    }));
  });

  it("does not create a Task Loop without an explicit execution target", async () => {
    const response = await POST(new Request("http://localhost/api/tasks/task_1/loop", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command: "start", commandId: "task_start_no_target" }),
    }), context);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ ok: false, error: "Execution target is required" });
    expect(startTaskLoop).not.toHaveBeenCalled();
  });

  it("starts a new Task LoopRun instead of restarting a cancelled Run", async () => {
    vi.mocked(startTaskLoop).mockResolvedValue({ id: "loop_run_task_2", engineKind: "graph_v1" });
    const response = await POST(new Request("http://localhost/api/tasks/task_1/loop", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        command: "start",
        commandId: "task_restart_1",
        loopRunId: "loop_run_cancelled_1",
        executionTarget: { type: "linux_worker_pool", workerPoolId: "a".repeat(32) },
      }),
    }), context);

    expect(response.status).toBe(201);
    expect(startTaskLoop).toHaveBeenCalledWith({
      actorUserId: "user_session",
      taskId: "task_1",
      commandId: "task_restart_1",
      executionTarget: { type: "linux_worker_pool", workerPoolId: "a".repeat(32) },
    });
    await expect(response.json()).resolves.toEqual({
      ok: true,
      result: { id: "loop_run_task_2", engineKind: "graph_v1" },
    });
  });

  it("starts a fresh Run for an intervention-waiting worker failure", async () => {
    vi.mocked(startTaskLoop).mockResolvedValue({ id: "loop_run_worker_retry", engineKind: "graph_v1" });
    const response = await POST(new Request("http://localhost/api/tasks/task_1/loop", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command: "start", commandId: "task_restart_worker_1", executionTarget: { type: "linux_worker_pool", workerPoolId: "a".repeat(32) } }),
    }), context);
    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({ ok: true, result: { id: "loop_run_worker_retry", engineKind: "graph_v1" } });
  });

  it("does not create a Task Loop when the command is invalid", async () => {
    const response = await POST(new Request("http://localhost/api/tasks/task_1/loop", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command: "finish", commandId: "task_finish_1" }),
    }), context);

    expect(response.status).toBe(400);
    expect(startTaskLoop).not.toHaveBeenCalled();
  });
});
