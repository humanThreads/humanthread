// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSmartTeamRun, inspectSmartTeamRun, type SmartTeamDefinition, type SmartTeamRun, type SmartTeamStepAttempt } from "@humanthread/orchestration-core";
import { SmartTeamFlow } from "./smart-team-flow";

const nav = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => nav }));
const base = "2026-11-17T01:00:00.000Z";
const fixedNow = "2026-11-18T09:00:00.000Z";
const definition: SmartTeamDefinition = { name: "研发团队", roles: [
  { key: "owner", name: "负责人", kind: "human", memberIds: ["u1"] },
  { key: "developer", name: "开发", kind: "agent", memberIds: ["a1", "a2"] },
], steps: [
  { key: "design", name: "需求澄清", kind: "human", roleKey: "owner", dependsOn: [], inputs: [], outputs: ["brief"] },
  { key: "dev-c1", name: "开发 C1", kind: "agent", roleKey: "developer", dependsOn: ["design"], inputs: ["brief"], outputs: ["retry-change"] },
  { key: "dev-c2", name: "开发 C2", kind: "agent", roleKey: "developer", dependsOn: ["design"], inputs: ["brief"], outputs: ["fallback-change"] },
  { key: "automated-test", name: "自动化测试", kind: "platform", dependsOn: ["dev-c1", "dev-c2"], inputs: ["retry-change", "fallback-change"], outputs: ["test-report"] },
  { key: "accept", name: "验收", kind: "gate", roleKey: "owner", dependsOn: ["automated-test"], inputs: ["test-report"], outputs: [], finalAcceptance: true },
  { key: "release-handoff", name: "交接发布", kind: "handoff", dependsOn: ["accept"], inputs: [], outputs: [] },
] };
const policy = { eligibleHumanIds: new Set(["u1", "u2"]), readyExecutorIds: new Set(["a1", "a2"]), readyPlatformStepKeys: new Set(["automated-test"]) };
const task = { id: "task-one", shortId: "JT100231", title: "支付失败率治理", createdAt: base };
const props = { projectId: "project/with space", runId: "d".repeat(32), task, mayOperate: true, assigneeName: "张明", people: [{ id: "u2", name: "李华" }], now: fixedNow };
function stateAtGate() {
  const state = createSmartTeamRun({ version: 3, definition, now: base });
  state.revision = 12;
  const progress: Record<string, [string, string?, string?]> = {
    design: [base, "2026-11-17T02:30:00Z", "brief"],
    "dev-c1": ["2026-11-17T09:30:00Z", "2026-11-18T01:00:00Z", "retry-change"],
    "dev-c2": ["2026-11-17T09:30:00Z", "2026-11-18T02:00:00Z", "fallback-change"],
    "automated-test": ["2026-11-18T02:30:00Z", "2026-11-18T07:00:00Z", "test-report"],
    accept: ["2026-11-18T08:30:00Z"],
  };
  for (const step of state.steps) {
    const p = progress[step.key];
    if (!p) continue;
    const [openedAt, finishedAt, key] = p;
    const attempt: SmartTeamStepAttempt = { openedAt, ...(finishedAt && { finishedAt }), round: 1, attempt: 1, status: finishedAt ? "succeeded" : "open", inputs: [],
      outputs: key && finishedAt ? [{ key, artifactId: `${key}-artifact`, version: "v2", environment: "测试集成环境",
        producerStepKey: step.key, producerRound: 1, producerAttempt: 1, recordedAt: finishedAt }] : [] };
    step.attempts = [attempt];
    step.status = finishedAt ? "succeeded" : "waiting_gate";
  }
  state.events.push({ type: "gate_opened", at: "2026-11-18T08:30:00Z", stepKey: "accept", round: 1, attempt: 1 });
  return state;
}
function failedState() {
  const state = stateAtGate();
  const failed = state.steps.find(({ key }) => key === "dev-c1")!;
  failed.status = "failed";
  failed.attempts[0] = { ...failed.attempts[0]!, status: "failed", reason: "测试集成环境不可用", outputs: [] };
  for (const step of state.steps.filter(({ key }) => key === "automated-test" || key === "accept")) {
    step.status = "pending";
    step.attempts = [];
  }
  state.events = state.events.filter(({ type }) => type !== "gate_opened");
  return state;
}
function renderFlow(state: SmartTeamRun, mayOperate = true) {
  return render(<SmartTeamFlow {...props} state={state} inspection={inspectSmartTeamRun(state, policy)} mayOperate={mayOperate} />);
}
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

describe("智能团队流转甘特", () => {
  it("短工序在时间条外显示可读名称，不拉长实际区间，也不遮住紧邻门禁", () => {
    const state = stateAtGate();
    const design = state.steps.find(({ key }) => key === "design")!;
    design.attempts[0] = { ...design.attempts[0]!, openedAt: "2026-11-18T08:27:00Z", finishedAt: "2026-11-18T08:29:00Z" };
    const { container } = renderFlow(state);
    const link = screen.getByRole("link", { name: /需求澄清 · 已完成 · 第 1 轮/ });
    const caption = within(link).getByText("需求澄清", { exact: true });
    expect(caption.getAttribute("data-flow-short-label")).not.toBeNull();
    expect(parseFloat(link.style.width)).toBeCloseTo(2 / (7 * 5 * 60) * 100);
    const gate = container.querySelector<HTMLElement>('[data-flow-step="accept"]')!;
    expect(gate.style.getPropertyValue("--track-offset")).not.toBe(link.style.getPropertyValue("--track-offset"));
  });
  it("按等时距标刻度；并行尝试使用相同起始时点，人工门禁使用已记录的等待时点", () => {
    const view = renderFlow(stateAtGate());
    const ticks = [...view.container.querySelectorAll<HTMLTimeElement>("[data-timeline-tick]")].map((node) => Date.parse(node.dateTime));
    expect(ticks).toHaveLength(7);
    const gaps = ticks.slice(1).map((time, index) => time - ticks[index]!);
    expect(new Set(gaps).size).toBe(1);
    expect(screen.getByText("11-17 09:00")).toBeTruthy();
    const a = view.container.querySelector<HTMLElement>('[data-flow-step="dev-c1"]')!;
    const b = view.container.querySelector<HTMLElement>('[data-flow-step="dev-c2"]')!;
    expect(a.style.left).toBe(b.style.left);
    expect(parseFloat(b.style.width)).toBeGreaterThan(parseFloat(a.style.width));
    expect(view.container.querySelector('[data-flow-step="accept"]')?.getAttribute("data-status")).toBe("waiting_gate");
    expect(screen.getByRole("link", { name: "去验收" }).getAttribute("href")).toBe(`/projects/project%2Fwith%20space/smart-teams?view=detail&run=${props.runId}`);
    expect(screen.getByRole("link", { name: /测试报告/ }).textContent).toContain("v2");
    expect(screen.queryByText("¥428")).toBeNull();
  });
  it("空尝试和失败状态不造进度；显示阻塞原因，只有有权人员可重试或改派", () => {
    const state = failedState();
    const view = renderFlow(state, false);
    expect(screen.getByText("1 项阻塞")).toBeTruthy();
    expect(screen.getAllByText("测试集成环境不可用").length).toBeGreaterThan(0);
    expect(view.container.querySelector('[data-flow-step="automated-test"]')).toBeNull();
    expect(view.container.querySelector('[data-flow-step="dev-c1"]')?.getAttribute("data-status")).toBe("failed");
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
    expect(screen.queryByRole("button", { name: "改派" })).toBeNull();
    expect(screen.getByRole("link", { name: "查看详情" })).toBeTruthy();
  });
  it("暂停携带版本与独立命令号，成功后刷新；暂停中不能提前请求恢复", async () => {
    const fetch = vi.fn<(path: string, init: { body: string }) => Promise<Response>>(async () => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    const state = stateAtGate();
    const view = renderFlow(state);
    fireEvent.click(screen.getByRole("button", { name: "暂停" }));
    await waitFor(() => expect(nav.refresh).toHaveBeenCalledTimes(1));
    expect(fetch).toHaveBeenCalledExactlyOnceWith(`/api/projects/project%2Fwith%20space/smart-team-runs/${props.runId}`, expect.objectContaining({ method: "POST",
      body: expect.stringContaining('"expectedRevision":12') }));
    expect(JSON.parse(fetch.mock.calls[0]![1].body)).toMatchObject({ type: "pause", commandId: expect.any(String), expectedRevision: 12 });
    const pausing: SmartTeamRun = { ...state, phase: "pausing", revision: 13 };
    view.rerender(<SmartTeamFlow {...props} state={pausing} inspection={inspectSmartTeamRun(pausing, policy)} />);
    expect((screen.getByRole("button", { name: "暂停中…" }) as HTMLButtonElement).disabled).toBe(true);
    const paused: SmartTeamRun = { ...pausing, phase: "paused", revision: 14 };
    view.rerender(<SmartTeamFlow {...props} state={paused} inspection={inspectSmartTeamRun(paused, policy)} />);
    fireEvent.click(screen.getByRole("button", { name: "恢复" }));
    await waitFor(() => expect(nav.refresh).toHaveBeenCalledTimes(2));
    expect(JSON.parse(fetch.mock.calls[1]![1].body)).toMatchObject({ type: "resume", expectedRevision: 14 });
  });
  it("不确定的重试结果仍发送相同命令；改派只提交项目候选、理由和本次尝试标记", async () => {
    const fetch = vi.fn().mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(Response.json({ ok: false, error: "步骤已更新" }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    renderFlow(failedState());
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect((await screen.findByRole("alert")).textContent).toContain("结果未确认");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("步骤已更新"));
    expect(fetch.mock.calls[0]![1].body).toBe(fetch.mock.calls[1]![1].body);
    expect(JSON.parse(fetch.mock.calls[0]![1].body)).toMatchObject({ type: "retry_step", stepKey: "dev-c1", round: 1, attempt: 1 });
    fireEvent.click(screen.getByRole("button", { name: "改派" }));
    const form = screen.getByRole("dialog", { name: "改派失败节点 · 开发 C1" });
    const submit = within(form).getByRole("button", { name: "确认改派" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.change(within(form).getByLabelText("项目成员"), { target: { value: "u2" } });
    fireEvent.change(within(form).getByLabelText("改派原因"), { target: { value: " 负责接手环境检查 " } });
    fireEvent.click(submit);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
    expect(JSON.parse(fetch.mock.calls[2]![1].body)).toMatchObject({ type: "reassign_step", expectedRevision: 12, stepKey: "dev-c1", round: 1, attempt: 1, assigneeId: "u2", reason: "负责接手环境检查" });
  });
});
