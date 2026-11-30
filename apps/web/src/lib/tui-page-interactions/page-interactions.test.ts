import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  attemptKeyOf,
  readAuthorizedTuiPageInteraction,
  registerTuiPageInteraction,
  submitTuiPageInteraction,
  tuiPageInteractionId,
} from "./page-interactions";

const mocks = vi.hoisted(() => ({
  prisma: {
    agentRun: { findUnique: vi.fn() },
    liveSession: { findFirst: vi.fn() },
    workflowInteraction: { findUnique: vi.fn(), create: vi.fn(), updateMany: vi.fn() },
  },
  assertCanReadProject: vi.fn(),
}));

vi.mock("@humanthread/db", () => ({
  prisma: mocks.prisma,
  assertCanReadProject: mocks.assertCanReadProject,
}));

const interaction = {
  id: "a".repeat(32),
  projectId: "project_1",
  taskId: "task_1",
  loopRunId: "loop_run_1",
  loopNodeRunId: "node_run_1",
  activationNo: 1,
  kind: "tui_page_interaction",
  status: "open",
  version: 1,
  messageSequence: 0,
  policySnapshot: {
    title: "章节审阅",
    entryPathDigest: "b".repeat(64),
    assetDigest: "c".repeat(64),
    submissionStatus: "open",
  },
  createdAt: new Date("2026-10-08T00:00:00.000Z"),
  closedAt: null,
};

describe("TUI page interactions", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.prisma.workflowInteraction.updateMany.mockResolvedValue({ count: 1 });
    mocks.prisma.liveSession.findFirst.mockResolvedValue({ id: "session_1" });
  });

  it("registers an interaction with control-plane metadata only", async () => {
    mocks.prisma.agentRun.findUnique.mockResolvedValue({
      id: "agent_run_1",
      projectId: "project_1",
      loopRunId: "loop_run_1",
      loopNodeRunId: "node_run_1",
      status: "running",
      loopNodeAttempt: { id: "loop_attempt_1" },
      loopNodeRun: {
        id: "node_run_1",
        activationNo: 1,
        loopRun: { id: "loop_run_1", projectId: "project_1", taskId: "task_1", status: "running" },
      },
    });

    const registered = await registerTuiPageInteraction({
      agentRunId: "agent_run_1",
      commandId: "command_1",
      title: "章节审阅",
      entryPath: "pages/index.html",
      assetDigest: "c".repeat(64),
    });
    expect(registered.interactionId).toMatch(/^[a-f0-9]{32}$/u);
    expect(registered.publicPath).toBe(`/loop-interactions/${registered.interactionId}`);
    expect(registered.status).toBe("open");

    const create = mocks.prisma.workflowInteraction.create.mock.calls[0]![0] as {
      data: Record<string, unknown>;
    };
    expect(JSON.stringify(create.data)).not.toContain("<");
    expect(create.data.kind).toBe("tui_page_interaction");
  });

  it("reopens the same live Attempt for a revised plan without reusing the previous submission", async () => {
    mocks.prisma.agentRun.findUnique.mockResolvedValue({
      id: "agent_run_1", projectId: "project_1", loopRunId: "loop_run_1", loopNodeRunId: "node_run_1", status: "running",
      loopNodeAttempt: { id: "loop_attempt_1" },
      loopNodeRun: { id: "node_run_1", activationNo: 1, loopRun: { id: "loop_run_1", status: "running", taskId: "task_1" } },
    });
    const id = tuiPageInteractionId({loopNodeRunId: "node_run_1", activationNo: 1, attemptKey: attemptKeyOf("loop_attempt_1")});
    mocks.prisma.workflowInteraction.findUnique.mockResolvedValue({
      id, kind: "tui_page_interaction", loopNodeRunId: "node_run_1", status: "submitted", version: 3,
      policySnapshot: {commandId: "plan-sha-old", entryPath: "generated/reviews/plan.html", submissionId: "old-submission", submissionStatus: "submitted"},
    });
    await registerTuiPageInteraction({agentRunId: "agent_run_1", commandId: "plan-sha-new", title: "修改后的章节规划", entryPath: "generated/reviews/plan.html", assetDigest: "d".repeat(64)});
    expect(mocks.prisma.workflowInteraction.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({id, status: "submitted", version: 3}),
      data: expect.objectContaining({status: "open", closedAt: null, policySnapshot: expect.objectContaining({commandId: "plan-sha-new", submissionStatus: "open"})}),
    }));
    const policy = mocks.prisma.workflowInteraction.updateMany.mock.calls[0]![0].data.policySnapshot;
    expect(policy).not.toHaveProperty("submissionId");
    expect(mocks.prisma.workflowInteraction.create).not.toHaveBeenCalled();
  });

  it("does not reopen a completed review when its command is retried", async () => {
    mocks.prisma.agentRun.findUnique.mockResolvedValue({id: "agent_run_1", projectId: "project_1", loopRunId: "loop_run_1", loopNodeRunId: "node_run_1", loopNodeAttempt: {id: "attempt_1"}, loopNodeRun: {activationNo: 1, loopRun: {id: "loop_run_1", status: "running"}}});
    mocks.prisma.workflowInteraction.findUnique.mockResolvedValue({...interaction, status: "submitted", policySnapshot: {commandId: "review_1"}});
    await expect(registerTuiPageInteraction({agentRunId: "agent_run_1", commandId: "review_1", title: "章节审阅", entryPath: "plan.html", assetDigest: "a".repeat(64)})).resolves.toMatchObject({status: "submitted"});
    expect(mocks.prisma.workflowInteraction.updateMany).not.toHaveBeenCalled();
  });

  it("rejects a stale browser page after the original Attempt starts a new review round", async () => {
    mocks.assertCanReadProject.mockResolvedValue({role: "contributor"});
    mocks.prisma.workflowInteraction.findUnique.mockResolvedValue({...interaction, policySnapshot: {commandId: "new-plan-hash", submissionStatus: "open"}});
    await expect(submitTuiPageInteraction({interactionId: interaction.id, userId: "human_1", submissionId: "submission_old", answers: {decision: ["confirm"]}, body: "确认", reviewCommandId: "old-plan-hash"} as Parameters<typeof submitTuiPageInteraction>[0])).rejects.toMatchObject({code: "interaction_revision_changed"});
    expect(mocks.prisma.workflowInteraction.updateMany).not.toHaveBeenCalled();
  });

  it("retries registration while its own page is already waiting", async () => {
    const id=tuiPageInteractionId({loopNodeRunId:"node_run_1",activationNo:1,attemptKey:attemptKeyOf("attempt_1")});
    mocks.prisma.agentRun.findUnique.mockResolvedValue({id:"agent_run_1",projectId:"project_1",loopRunId:"loop_run_1",loopNodeRunId:"node_run_1",status:"waiting_tui_interaction",loopNodeAttempt:{id:"attempt_1"},loopNodeRun:{activationNo:1,waitingReason:`tui_page_interaction:${id}`,loopRun:{id:"loop_run_1",status:"waiting"}}});
    mocks.prisma.workflowInteraction.findUnique.mockResolvedValue({...interaction,id,policySnapshot:{commandId:"review_1"}});
    await expect(registerTuiPageInteraction({agentRunId:"agent_run_1",commandId:"review_1",title:"规划",entryPath:"plan.html",assetDigest:"a".repeat(64)})).resolves.toMatchObject({interactionId:id});
  });

  it("rejects an old bootstrap that omitted the review round", async () => {
    mocks.assertCanReadProject.mockResolvedValue({role:"contributor"});
    mocks.prisma.workflowInteraction.findUnique.mockResolvedValue({...interaction,policySnapshot:{commandId:"new-round",submissionStatus:"open"}});
    await expect(submitTuiPageInteraction({interactionId:interaction.id,userId:"human_1",submissionId:"old-page",answers:{},body:"旧确认"})).rejects.toMatchObject({code:"interaction_revision_changed"});
  });

  it("rejects another revision after registration before the waiting transition", async () => {
    mocks.prisma.agentRun.findUnique.mockResolvedValue({id:"agent_run_1",projectId:"project_1",loopRunId:"loop_run_1",loopNodeRunId:"node_run_1",status:"running",loopNodeAttempt:{id:"attempt_1"},loopNodeRun:{activationNo:1,loopRun:{id:"loop_run_1",status:"running"}}});
    mocks.prisma.workflowInteraction.findUnique.mockResolvedValue({...interaction,policySnapshot:{commandId:"round_B",entryPath:"plan.html",assetDigest:"a".repeat(64)}});
    await expect(registerTuiPageInteraction({agentRunId:"agent_run_1",commandId:"round_C",title:"另一版规划",entryPath:"plan.html",assetDigest:"b".repeat(64)})).rejects.toMatchObject({code:"tui_page_conflict"});
    expect(mocks.prisma.workflowInteraction.updateMany).not.toHaveBeenCalled();
  });

  it("rejects changing the page under an existing open command", async () => {
    mocks.prisma.agentRun.findUnique.mockResolvedValue({id:"agent_run_1",projectId:"project_1",loopRunId:"loop_run_1",loopNodeRunId:"node_run_1",status:"running",loopNodeAttempt:{id:"attempt_1"},loopNodeRun:{activationNo:1,loopRun:{id:"loop_run_1",status:"running"}}});
    mocks.prisma.workflowInteraction.findUnique.mockResolvedValue({...interaction,policySnapshot:{commandId:"round_B",entryPath:"plan.html",assetDigest:"a".repeat(64)}});
    await expect(registerTuiPageInteraction({agentRunId:"agent_run_1",commandId:"round_B",title:"规划",entryPath:"plan.html",assetDigest:"b".repeat(64)})).rejects.toMatchObject({code:"tui_page_conflict"});
    expect(mocks.prisma.workflowInteraction.updateMany).not.toHaveBeenCalled();
  });

  it("does not erase a newer answer when an older review command is replayed", async () => {
    mocks.prisma.agentRun.findUnique.mockResolvedValue({id:"agent_run_1",projectId:"project_1",loopRunId:"loop_run_1",loopNodeRunId:"node_run_1",status:"running",loopNodeAttempt:{id:"attempt_1"},loopNodeRun:{activationNo:1,loopRun:{id:"loop_run_1",status:"running"}}});
    const {createHash}=await import("node:crypto");
    mocks.prisma.workflowInteraction.findUnique.mockResolvedValue({...interaction,status:"submitted",policySnapshot:{commandId:"round_B",completedCommandDigests:[createHash("sha256").update("round_A").digest("hex")],submissionId:"answer_B"}});
    await expect(registerTuiPageInteraction({agentRunId:"agent_run_1",commandId:"round_A",title:"旧规划",entryPath:"plan.html",assetDigest:"a".repeat(64)})).rejects.toMatchObject({code:"tui_page_conflict"});
    expect(mocks.prisma.workflowInteraction.updateMany).not.toHaveBeenCalled();
  });

  it("rejects anonymous access before any interaction lookup", async () => {
    await expect(readAuthorizedTuiPageInteraction({ interactionId: interaction.id, userId: "" }))
      .rejects.toMatchObject({ code: "unauthorized" });
    expect(mocks.prisma.workflowInteraction.findUnique).not.toHaveBeenCalled();
  });

  it("returns 404 semantics for a non-member without leaking interaction metadata", async () => {
    mocks.prisma.workflowInteraction.findUnique.mockResolvedValue(interaction);
    mocks.assertCanReadProject.mockRejectedValue(Object.assign(new Error("denied"), { code: "authorization_denied" }));

    await expect(readAuthorizedTuiPageInteraction({ interactionId: interaction.id, userId: "user_1" }))
      .resolves.toBeNull();
  });

  it("returns readable metadata to a project member and marks submit capability", async () => {
    mocks.prisma.workflowInteraction.findUnique.mockResolvedValue(interaction);
    mocks.assertCanReadProject.mockResolvedValue({ role: "contributor" });

    await expect(readAuthorizedTuiPageInteraction({ interactionId: interaction.id, userId: "user_1" }))
      .resolves.toMatchObject({
        interactionId: interaction.id,
        projectId: "project_1",
        title: "章节审阅",
        canSubmit: true,
        liveSessionId: "session_1",
      });
  });

  it("returns the existing interaction when the Agent repeats the same open call", async () => {
    // A Worker retry after a failed state transition must not be poisoned by
    // the row the first call already created, otherwise the Agent can never
    // obtain the authorized link and the node dead-ends in an intervention.
    mocks.prisma.agentRun.findUnique.mockResolvedValue({
      id: "agent_run_1",
      projectId: "project_1",
      loopRunId: "loop_run_1",
      loopNodeRunId: "node_run_1",
      status: "running",
      loopNodeAttempt: { id: "loop_attempt_1" },
      loopNodeRun: {
        id: "node_run_1",
        activationNo: 1,
        loopRun: { id: "loop_run_1", projectId: "project_1", taskId: "task_1", status: "running" },
      },
    });
    const sameAttemptId = tuiPageInteractionId({
      loopNodeRunId: "node_run_1",
      activationNo: 1,
      attemptKey: attemptKeyOf("loop_attempt_1"),
    });
    mocks.prisma.workflowInteraction.findUnique.mockResolvedValue({
      ...interaction,
      id: sameAttemptId,
      policySnapshot: {commandId:"page-smoke-1", entryPath:"smoke/interaction.html", assetDigest:"c".repeat(64)},
      loopRunId: "loop_run_1",
      loopNodeRunId: "node_run_1",
    });

    const registered = await registerTuiPageInteraction({
      agentRunId: "agent_run_1",
      commandId: "page-smoke-1",
      title: "页面交互联调确认",
      entryPath: "smoke/interaction.html",
      assetDigest: "c".repeat(64),
    });

    expect(registered).toEqual({
      interactionId: sameAttemptId,
      publicPath: `/loop-interactions/${sameAttemptId}`,
      status: "open",
    });
    expect(mocks.prisma.workflowInteraction.create).not.toHaveBeenCalled();
  });

  it("returns the same interaction id when the same attempt opens twice", async () => {
    mocks.prisma.agentRun.findUnique.mockResolvedValue({
      id: "agent_run_1",
      projectId: "project_1",
      loopRunId: "loop_run_1",
      loopNodeRunId: "node_run_1",
      status: "running",
      loopNodeAttempt: { id: "loop_attempt_1" },
      loopNodeRun: {
        id: "node_run_1",
        activationNo: 1,
        loopRun: { id: "loop_run_1", projectId: "project_1", taskId: "task_1", status: "running" },
      },
    });
    mocks.prisma.workflowInteraction.findUnique.mockResolvedValueOnce(null);

    const first = await registerTuiPageInteraction({
      agentRunId: "agent_run_1",
      commandId: "command_open_1",
      title: "章节审阅",
      entryPath: "pages/index.html",
      assetDigest: "c".repeat(64),
    });

    const created = mocks.prisma.workflowInteraction.create.mock.calls[0]![0] as {
      data: Record<string, unknown>;
    };
    expect(created.data.attemptKey).toBe(attemptKeyOf("loop_attempt_1"));
    expect(created.data.id).toBe(first.interactionId);

    mocks.prisma.workflowInteraction.findUnique.mockResolvedValueOnce({
      ...interaction,
      id: first.interactionId,
      policySnapshot: {commandId:"command_open_1", entryPath:"pages/index.html", assetDigest:"c".repeat(64)},
      loopRunId: "loop_run_1",
      loopNodeRunId: "node_run_1",
    });
    await expect(registerTuiPageInteraction({
      agentRunId: "agent_run_1",
      commandId: "command_open_1",
      title: "章节审阅",
      entryPath: "pages/index.html",
      assetDigest: "c".repeat(64),
    })).resolves.toEqual(first);
    expect(mocks.prisma.workflowInteraction.create).toHaveBeenCalledTimes(1);
  });

  it("returns a different interaction id for a new attempt", async () => {
    const run = (attemptId: string) => ({
      id: "agent_run_1",
      projectId: "project_1",
      loopRunId: "loop_run_1",
      loopNodeRunId: "node_run_1",
      status: "running",
      loopNodeAttempt: { id: attemptId },
      loopNodeRun: {
        id: "node_run_1",
        activationNo: 1,
        loopRun: { id: "loop_run_1", projectId: "project_1", taskId: "task_1", status: "running" },
      },
    });
    // 每次登记都读到「还没有这一行的交互」：新 Attempt 必须能开出自己的链接。
    mocks.prisma.workflowInteraction.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);

    mocks.prisma.agentRun.findUnique.mockResolvedValueOnce(run("loop_attempt_1"));
    const first = await registerTuiPageInteraction({
      agentRunId: "agent_run_1",
      commandId: "command_open_1",
      title: "章节审阅",
      entryPath: "pages/index.html",
      assetDigest: "c".repeat(64),
    });

    mocks.prisma.agentRun.findUnique.mockResolvedValueOnce(run("loop_attempt_2"));
    const second = await registerTuiPageInteraction({
      agentRunId: "agent_run_1",
      commandId: "command_open_1",
      title: "章节审阅",
      entryPath: "pages/index.html",
      assetDigest: "c".repeat(64),
    });

    // 重跑出来的新 Attempt 必须拿到自己的链接，旧链接留给旧交互的终态展示。
    expect(second.interactionId).not.toBe(first.interactionId);
    expect(second.publicPath).not.toBe(first.publicPath);
  });

  it("rejects a page interaction registered for another attempt's key", async () => {
    mocks.prisma.agentRun.findUnique.mockResolvedValue({
      id: "agent_run_1",
      projectId: "project_1",
      loopRunId: "loop_run_1",
      loopNodeRunId: "node_run_1",
      status: "running",
      loopNodeAttempt: { id: "loop_attempt_1" },
      loopNodeRun: {
        id: "node_run_1",
        activationNo: 1,
        loopRun: { id: "loop_run_1", projectId: "project_1", taskId: "task_1", status: "running" },
      },
    });

    // 调用方自报的 attemptKey 只是待核对的声明，身份必须以 Attempt 行为准。
    await expect(registerTuiPageInteraction({
      agentRunId: "agent_run_1",
      commandId: "command_open_1",
      title: "章节审阅",
      entryPath: "pages/index.html",
      assetDigest: "c".repeat(64),
      attemptKey: attemptKeyOf("loop_attempt_2"),
    })).rejects.toMatchObject({ code: "stale_lease" });
    expect(mocks.prisma.workflowInteraction.create).not.toHaveBeenCalled();
  });

  it("returns the winning interaction when two opens of the same attempt race", async () => {
    mocks.prisma.agentRun.findUnique.mockResolvedValue({
      id: "agent_run_1",
      projectId: "project_1",
      loopRunId: "loop_run_1",
      loopNodeRunId: "node_run_1",
      status: "running",
      loopNodeAttempt: { id: "loop_attempt_1" },
      loopNodeRun: {
        id: "node_run_1",
        activationNo: 1,
        loopRun: { id: "loop_run_1", projectId: "project_1", taskId: "task_1", status: "running" },
      },
    });
    const winnerId = tuiPageInteractionId({
      loopNodeRunId: "node_run_1",
      activationNo: 1,
      attemptKey: attemptKeyOf("loop_attempt_1"),
    });
    // 并发登记：先查为空，create 撞唯一索引，重读拿到对手写下的那一行。
    mocks.prisma.workflowInteraction.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: winnerId, kind: "tui_page_interaction", loopNodeRunId: "node_run_1", status:"open", policySnapshot:{commandId:"command_open_1",entryPath:"pages/index.html",assetDigest:"c".repeat(64)} });
    mocks.prisma.workflowInteraction.create.mockRejectedValueOnce(Object.assign(
      new Error("Unique constraint failed on the fields: (`id`)"),
      { code: "P2002" },
    ));

    await expect(registerTuiPageInteraction({
      agentRunId: "agent_run_1",
      commandId: "command_open_1",
      title: "章节审阅",
      entryPath: "pages/index.html",
      assetDigest: "c".repeat(64),
    })).resolves.toEqual({
      interactionId: winnerId,
      publicPath: `/loop-interactions/${winnerId}`,
      status: "open",
    });
  });

  it("rejects a different review winning the initial create race", async () => {
    mocks.prisma.agentRun.findUnique.mockResolvedValue({id:"agent_run_1",projectId:"project_1",loopRunId:"loop_run_1",loopNodeRunId:"node_run_1",status:"running",loopNodeAttempt:{id:"attempt_1"},loopNodeRun:{activationNo:1,loopRun:{id:"loop_run_1",status:"running"}}});
    mocks.prisma.workflowInteraction.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({...interaction,policySnapshot:{commandId:"round_B",entryPath:"plan.html",assetDigest:"a".repeat(64)}});
    mocks.prisma.workflowInteraction.create.mockRejectedValueOnce(Object.assign(new Error("conflict"),{code:"P2002"}));
    await expect(registerTuiPageInteraction({agentRunId:"agent_run_1",commandId:"round_C",title:"规划",entryPath:"plan.html",assetDigest:"a".repeat(64)})).rejects.toMatchObject({code:"tui_page_conflict"});
  });

  it("converts an unresolvable registration conflict into a structured code", async () => {
    mocks.prisma.agentRun.findUnique.mockResolvedValue({
      id: "agent_run_1",
      projectId: "project_1",
      loopRunId: "loop_run_1",
      loopNodeRunId: "node_run_1",
      status: "running",
      loopNodeAttempt: { id: "loop_attempt_1" },
      loopNodeRun: {
        id: "node_run_1",
        activationNo: 1,
        loopRun: { id: "loop_run_1", projectId: "project_1", taskId: "task_1", status: "running" },
      },
    });
    mocks.prisma.workflowInteraction.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);
    mocks.prisma.workflowInteraction.create.mockRejectedValueOnce(Object.assign(
      new Error("Unique constraint failed on the fields: (`id`)"),
      { code: "P2002" },
    ));

    // 连对手的行都读不到时也不能把原始持久化异常抛给模型。
    await expect(registerTuiPageInteraction({
      agentRunId: "agent_run_1",
      commandId: "command_open_1",
      title: "章节审阅",
      entryPath: "pages/index.html",
      assetDigest: "c".repeat(64),
    })).rejects.toMatchObject({ code: "tui_page_conflict" });
  });

  it("is idempotent for a repeated submission id", async () => {
    mocks.prisma.workflowInteraction.findUnique
      .mockResolvedValueOnce(interaction)
      .mockResolvedValueOnce({
        ...interaction,
        policySnapshot: {
          ...interaction.policySnapshot,
          submissionStatus: "pending_delivery",
          submissionId: "submission_1",
        },
      })
      .mockResolvedValue({...interaction, policySnapshot:{...interaction.policySnapshot,submissionStatus:"pending_delivery",submissionId:"submission_1"}});
    mocks.assertCanReadProject.mockResolvedValue({ role: "contributor" });

    await expect(submitTuiPageInteraction({
      interactionId: interaction.id,
      userId: "user_1",
      submissionId: "submission_1",
      answers: { decision: ["approve"] },
      body: "approved",
    })).resolves.toEqual({ status: "pending_delivery", submissionId: "submission_1" });
    await expect(submitTuiPageInteraction({
      interactionId: interaction.id,
      userId: "user_1",
      submissionId: "submission_1",
      answers: { decision: ["approve"] },
      body: "approved",
    })).resolves.toEqual({ status: "pending_delivery", submissionId: "submission_1" });
  });

  it("rejects a second submission while the first is still pending TUI delivery", async () => {
    mocks.prisma.workflowInteraction.findUnique.mockResolvedValue({
      ...interaction,
      policySnapshot: {
        ...interaction.policySnapshot,
        submissionStatus: "pending_delivery",
        submissionId: "submission_1",
      },
    });
    mocks.assertCanReadProject.mockResolvedValue({ role: "contributor" });

    await expect(submitTuiPageInteraction({
      interactionId: interaction.id,
      userId: "user_1",
      submissionId: "submission_2",
      answers: {},
      body: "second",
    })).rejects.toMatchObject({ code: "interaction_submission_pending" });
    expect(mocks.prisma.workflowInteraction.updateMany).not.toHaveBeenCalled();
  });
});
