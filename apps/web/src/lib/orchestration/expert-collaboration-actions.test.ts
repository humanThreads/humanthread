import { describe, expect, it, vi } from "vitest";
import {
  decideExpertRequest,
  inviteExpertToTask,
  type ExpertCollaborationActionDependencies,
} from "./expert-collaboration-actions";

const digest = (char: string) => char.repeat(32);
const input = {
  actorUserId: "user_owner", projectId: "project_1", taskId: "task_1",
  capabilityId: digest("a"), capabilityVersionId: digest("b"),
  objective: "请分析首屏失败率", clientCommandId: "cmd-invite-1",
} as const;

function dependencies(): ExpertCollaborationActionDependencies {
  return {
    authorizeTaskWrite: vi.fn(async () => true),
    checkCapability: vi.fn(async () => ({ ready: true })),
    createRequest: vi.fn(async () => ({ requestId: digest("c"), created: true, status: "open", revision: 1 })),
    startAttempt: vi.fn(async () => ({ requestId: digest("c"), attemptId: digest("d"), attemptNo: 1, leaseGeneration: 1, revision: 2, created: true })),
    decideRequest: vi.fn(async () => ({ requestId: digest("c"), status: "accepted", revision: 2 })),
  };
}

describe("专家邀请动作", () => {
  it("能力就绪、有写权限时创建请求并启动尝试", async () => {
    const deps = dependencies();
    const result = await inviteExpertToTask(input, deps);
    expect(result).toMatchObject({ requestId: digest("c"), attemptId: digest("d") });
    expect(deps.createRequest).toHaveBeenCalledWith(expect.objectContaining({
      projectId: "project_1", taskId: "task_1", createdByUserId: "user_owner",
      questionSnapshot: expect.objectContaining({ objective: "请分析首屏失败率", capabilityId: digest("a") }),
    }));
    expect(deps.startAttempt).toHaveBeenCalledWith(expect.objectContaining({
      requestId: digest("c"), actorUserId: "user_owner", capabilityVersionId: digest("b"),
      authorizedCapabilityVersionId: digest("b"), executionTarget: "local_gateway",
    }));
  });

  it("无写权限或能力未就绪时拒绝，不创建请求", async () => {
    const denied = dependencies();
    denied.authorizeTaskWrite = vi.fn(async () => false);
    await expect(inviteExpertToTask(input, denied)).rejects.toMatchObject({ code: "expert_invite_forbidden" });
    expect(denied.createRequest).not.toHaveBeenCalled();

    const notReady = dependencies();
    notReady.checkCapability = vi.fn(async () => ({ ready: false, reason: "executor_not_configured" }));
    await expect(inviteExpertToTask(input, notReady)).rejects.toMatchObject({ code: "expert_invite_not_ready", reason: "executor_not_configured" });
    expect(notReady.createRequest).not.toHaveBeenCalled();
  });

  it("输入不完整时明确拒绝", async () => {
    const deps = dependencies();
    await expect(inviteExpertToTask({ ...input, objective: "" }, deps)).rejects.toMatchObject({ code: "expert_invite_invalid" });
  });
  it("负责人可采纳/退回/补材料，校验权限与修订号", async () => {
    const deps = dependencies();
    await expect(decideExpertRequest({
      actorUserId: "user_owner", projectId: "project_1", taskId: "task_1", requestId: digest("c"),
      decision: "accepted", reason: "证据充分", expectedRevision: 1,
    }, deps)).resolves.toMatchObject({ status: "accepted", revision: 2 });
    expect(deps.decideRequest).toHaveBeenCalledWith(expect.objectContaining({ decision: "accepted", expectedRevision: 1 }));

    const denied = dependencies();
    denied.authorizeTaskWrite = vi.fn(async () => false);
    await expect(decideExpertRequest({
      actorUserId: "user_owner", projectId: "project_1", taskId: "task_1", requestId: digest("c"),
      decision: "rework", reason: "需补充", expectedRevision: 1,
    }, denied)).rejects.toMatchObject({ code: "expert_invite_forbidden" });
    await expect(decideExpertRequest({
      actorUserId: "user_owner", projectId: "project_1", taskId: "task_1", requestId: digest("c"),
      decision: "accepted", reason: "", expectedRevision: 1,
    }, deps)).rejects.toMatchObject({ code: "expert_invite_invalid" });
  });

});
