// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { WorkflowApprovalControls } from "./workflow-approval-controls";
import { WorkflowInteractionComposer } from "./workflow-interaction-composer";
import { WorkflowInteractionThread } from "./workflow-interaction-thread";

const openInteraction = { id: "interaction_1", kind: "requirement_conversation", status: "open", version: 1, messages: [], decision: null };

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("workflow interaction workspace controls", () => {
  it("历史路径解析失败显示技术处理步骤，恢复仍执行当前节点", async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(<WorkflowApprovalControls interaction={{ ...openInteraction, kind: "runtime_intervention", policySnapshot: { failureCode: "stage_artifact_ambiguous", category: "requirement_unclear" }, capabilities: { canSubmit: true } }} onSubmitIntervention={onSubmit} />);
    expect(screen.getByText(/无需重新提交确认/)).toBeTruthy();
    expect(screen.getByRole("option", { name: "修复后从当前节点继续" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "确认需求" })).toBeNull();
    fireEvent.change(screen.getByRole("textbox", { name: "处理说明" }), { target: { value: "维护人员已修复路径绑定，保留现有确认和草稿继续检查" } });
    fireEvent.click(screen.getByRole("button", { name: "确认提交" }));
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("resume_checkpoint", "维护人员已修复路径绑定，保留现有确认和草稿继续检查", false));
  });
  it("submits free text and structured answers", async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(<WorkflowInteractionComposer interaction={openInteraction} fields={[{ key: "confirmed", label: "需求是否确认", control: "single_select", options: [{ value: "yes", label: "确定" }, { value: "no", label: "否" }], required: true }]} onSubmit={onSubmit} enabled />);
    fireEvent.change(screen.getByLabelText("需求是否确认"), { target: { value: "yes" } });
    fireEvent.change(screen.getByLabelText("输入回复"), { target: { value: "已核对" } });
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ body: "已核对", answers: { confirmed: ["yes"] } })));
  });

  it("submits page replies through the page callback and waits for Worker acknowledgement", async () => {
    const requests: Array<{ url: string; payload: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      requests.push({ url: String(url), payload: JSON.parse(init.body) });
      return Response.json({ ok: true, result: { status: "pending_delivery", submissionId: "submitted" } });
    }));
    const onSubmit = vi.fn();
    render(<WorkflowInteractionComposer interaction={{ ...openInteraction, id: "c".repeat(32), kind: "tui_page_interaction" }} onSubmit={onSubmit} />);
    fireEvent.change(screen.getByLabelText("输入回复"), { target: { value: "确认 JT100033 CH-001" } });
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
    await vi.waitFor(() => expect(screen.getByRole("status").textContent).toContain("等待 Worker 接收"));
    expect(requests).toEqual([{ url: "/api/loop-interactions/cccccccccccccccccccccccccccccccc/submissions", payload: { submissionId: expect.any(String), body: "确认 JT100033 CH-001", answers: {} } }]);
    expect(onSubmit).not.toHaveBeenCalled();
    expect((screen.getByRole("button", { name: "发送消息" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("keeps the reply and reports submission failures so the member can retry", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      calls += 1;
      return calls === 1 ? Response.json({ ok: false, errorCode: "unauthorized" }, { status: 401 }) : Response.json({ ok: true, result: { status: "pending_delivery" } });
    }));
    render(<WorkflowInteractionComposer interaction={{ ...openInteraction, id: "c".repeat(32), kind: "tui_page_interaction" }} onSubmit={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("输入回复"), { target: { value: "确认 JT100033 CH-001" } });
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
    await vi.waitFor(() => expect(screen.getByRole("alert").textContent).toContain("重新登录"));
    expect((screen.getByLabelText("输入回复") as HTMLTextAreaElement).value).toBe("确认 JT100033 CH-001");
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
    await vi.waitFor(() => expect(screen.getByRole("status").textContent).toContain("等待 Worker 接收"));
  });

  it("does not offer business approval buttons for a page interaction", () => {
    render(<WorkflowApprovalControls interaction={{ ...openInteraction, kind: "tui_page_interaction" }} canConfirm canDecideApproval />);
    expect(screen.queryByRole("button", { name: "同意" })).toBeNull();
    expect(screen.queryByLabelText("审批说明")).toBeNull();
  });

  it("retains ordinary discussion input when its request rejects", async () => {
    render(<WorkflowInteractionComposer interaction={openInteraction} onSubmit={async () => { throw new Error("交互更新失败"); }} />);
    fireEvent.change(screen.getByLabelText("输入回复"), { target: { value: "修改意见" } });
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
    await vi.waitFor(() => expect(screen.getByRole("alert").textContent).toContain("交互更新失败"));
    expect((screen.getByLabelText("输入回复") as HTMLTextAreaElement).value).toBe("修改意见");
  });

  it("hides mutation controls and keeps immutable history after a decision", () => {
    render(<><WorkflowInteractionThread interaction={{ ...openInteraction, status: "approved", messages: [{ id: "m1", actorType: "agent", actorId: "a1", body: "请审批", answers: {}, createdAt: "2026-08-05T10:00:00.000Z" }], decision: { decision: "approved", reason: null } }} /><WorkflowApprovalControls interaction={{ ...openInteraction, status: "approved" }} canConfirm canDecideApproval /></>);
    expect(screen.getAllByText("用户已批准").length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: "同意" })).toBeNull();
  });

  it("shows each speaker's confirmation state and lets the current speaker confirm", async () => {
    const onConfirmPosition = vi.fn().mockResolvedValue(undefined);
    const interaction = {
      ...openInteraction,
      kind: "runtime_intervention",
      discussionState: {
        phase: "ordinary",
        activeSpeakerKey: null,
        speakers: [
          { speakerKey: "a".repeat(32), actorUserId: "user_a", displayName: "Alice", latestSequence: 3, confirmed: false },
          { speakerKey: "b".repeat(32), actorUserId: "user_b", displayName: "Bob", latestSequence: 4, confirmed: true },
        ],
        conflicts: [],
        missingConfirmationCount: 1,
        missingSpeakerKeys: ["a".repeat(32)],
        allSpeakersConfirmed: false,
        hasConflict: false,
      },
      capabilities: {
        canReply: true,
        canConfirmOwnPosition: true,
        canSubmit: false,
        canDelegateConflictSpeaker: false,
        canResolveConflict: false,
      },
    };

    render(<>
      <WorkflowInteractionThread interaction={interaction} />
      <WorkflowApprovalControls interaction={interaction} onConfirmPosition={onConfirmPosition} />
    </>);

    expect(screen.getByText("Alice")).toBeTruthy();
    expect(screen.getByText("Bob")).toBeTruthy();
    expect(screen.getByText("等待 Alice 确认")).toBeTruthy();
    const button = screen.getByRole("button", { name: "确认我的意见" });
    expect((button as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(button);
    await vi.waitFor(() => expect(onConfirmPosition).toHaveBeenCalledOnce());
  });

  it("explains why the assignee cannot submit while another speaker is unconfirmed", () => {
    const interaction = {
      ...openInteraction,
      kind: "runtime_intervention",
      discussionState: {
        phase: "ordinary",
        activeSpeakerKey: null,
        speakers: [{ speakerKey: "a".repeat(32), actorUserId: "user_a", displayName: "Alice", latestSequence: 3, confirmed: false }],
        conflicts: [],
        missingConfirmationCount: 1,
        missingSpeakerKeys: ["a".repeat(32)],
        allSpeakersConfirmed: false,
        hasConflict: false,
      },
      capabilities: { canReply: true, canConfirmOwnPosition: false, canSubmit: false, canDelegateConflictSpeaker: false, canResolveConflict: false },
    };

    render(<WorkflowApprovalControls interaction={interaction} />);

    expect(screen.getByText("等待所有发言人确认后，任务负责人才能提交")).toBeTruthy();
    expect((screen.getByRole("button", { name: "确认提交" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("explains each recovery action's effect before the member submits", () => {
    // "补齐依赖并恢复" used to fail after submit when the Attempt had no Loop
    // checkpoint. The control now states what each action does up front.
    const interaction = {
      ...openInteraction,
      kind: "runtime_intervention",
      discussionState: { phase: "ordinary", activeSpeakerKey: null, speakers: [], conflicts: [], missingConfirmationCount: 0, missingSpeakerKeys: [], allSpeakersConfirmed: true, hasConflict: false },
      capabilities: { canReply: true, canConfirmOwnPosition: false, canSubmit: true, canDelegateConflictSpeaker: false, canResolveConflict: false },
    };

    render(<WorkflowApprovalControls interaction={interaction} />);

    expect(screen.getByText(/补齐依赖并恢复：按人的说明重新执行当前节点/)).toBeTruthy();
    expect(screen.getByText(/终止运行：结束这次 Loop 运行/)).toBeTruthy();
    expect(screen.getByText(/修正范围并回流：把执行退回到所选上游节点/)).toBeTruthy();
  });

  it("supports project-owner delegation and active conflict-speaker direct submission", async () => {
    const onDelegate = vi.fn().mockResolvedValue(undefined);
    const onSubmitIntervention = vi.fn().mockResolvedValue(undefined);
    const base = {
      ...openInteraction,
      kind: "runtime_intervention",
      discussionState: {
        phase: "conflict_resolution",
        activeSpeakerKey: "a".repeat(32),
        speakers: [{ speakerKey: "a".repeat(32), actorUserId: "user_a", displayName: "Alice", latestSequence: 6, confirmed: false }],
        conflicts: [{ topicKey: "source", optionKeys: ["existing", "new"] }],
        missingConfirmationCount: 1,
        missingSpeakerKeys: ["a".repeat(32)],
        allSpeakersConfirmed: false,
        hasConflict: true,
      },
    };

    render(<WorkflowApprovalControls interaction={{
      ...base,
      capabilities: {
        canReply: true,
        canConfirmOwnPosition: false,
        canSubmit: false,
        canDelegateConflictSpeaker: true,
        canResolveConflict: false,
        conflictSpeakerCandidates: [{ userId: "user_b", displayName: "Bob" }],
      },
    }} onDelegateConflictSpeaker={onDelegate} />);
    fireEvent.change(screen.getByLabelText("转交二次发言人"), { target: { value: "user_b" } });
    fireEvent.click(screen.getByRole("button", { name: "转交发言权" }));
    await vi.waitFor(() => expect(onDelegate).toHaveBeenCalledWith("user_b"));

    cleanup();
    render(<WorkflowApprovalControls interaction={{
      ...base,
      capabilities: { canReply: true, canConfirmOwnPosition: false, canSubmit: false, canDelegateConflictSpeaker: false, canResolveConflict: true },
    }} onSubmitIntervention={onSubmitIntervention} />);
    fireEvent.change(screen.getByLabelText("恢复动作"), { target: { value: "terminate" } });
    fireEvent.click(screen.getByRole("button", { name: "确认提交" }));
    await vi.waitFor(() => expect(onSubmitIntervention).toHaveBeenCalledWith("terminate", "", false));
  });
});

// 持久审阅制品必须在确认会话中可打开，不能依赖已结束的 Worker 会话。
it("shows a durable review artifact link inside the confirmation thread", () => {
  render(<WorkflowInteractionThread interaction={{ ...openInteraction, policySnapshot: {
    reviewPages: [{ artifactId: "a".repeat(32), fileName: "章节规划.html" }],
  } }} />);
  expect(screen.getByRole("link", { name: "在新窗口打开" }).getAttribute("href"))
    .toBe(`/api/loop-artifacts/${"a".repeat(32)}`);
});
