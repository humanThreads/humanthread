// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { SmartTeamRun, SmartTeamRunEvidenceRef, SmartTeamRunInspection } from "@humanthread/orchestration-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as readModel from "@/lib/orchestration/smart-team-run-read";
import { SmartTeamRunDetail } from "./smart-team-run-detail";

const nav = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => nav }));

const openedAt = "2026-11-18T08:10:00.000Z";
const evidence: SmartTeamRunEvidenceRef = { key: "test-report", artifactId: "evidence-test-2", version: "v2", environment: "隔离测试环境", producerStepKey: "check", producerRound: 2, producerAttempt: 2, recordedAt: openedAt };
const state: SmartTeamRun = {
  schemaVersion: 1, version: 3, revision: 9, round: 2, phase: "active", reworkTargets: [], receipts: [],
  definition: { name: "SaaS 研发团队", roles: [{ key: "owner", kind: "human", name: "验收负责人", memberIds: ["owner-1"] }], steps: [
    { key: "check", name: "验证交付物", kind: "human", roleKey: "owner", dependsOn: [], inputs: [], outputs: ["test-report"] },
    { key: "accept", name: "验收", kind: "gate", roleKey: "owner", finalAcceptance: true, dependsOn: ["check"], inputs: ["test-report"], outputs: [] },
    { key: "handoff", name: "发布交接", kind: "handoff", dependsOn: ["accept"], inputs: [], outputs: [] },
  ] },
  steps: [
    { key: "check", round: 2, attempt: 2, status: "succeeded", attempts: [{ round: 1, attempt: 1, status: "succeeded", openedAt, inputs: [], invalidatedByRound: 2, outputs: [{ ...evidence, version: "v1", artifactId: "obsolete", producerRound: 1, producerAttempt: 1 }] },
      { round: 2, attempt: 2, status: "succeeded", openedAt, finishedAt: openedAt, inputs: [], outputs: [evidence] }] },
    { key: "accept", round: 2, attempt: 2, status: "waiting_gate", attempts: [{ round: 2, attempt: 2, status: "open", openedAt, inputs: [evidence], outputs: [] }] },
    { key: "handoff", round: 2, attempt: 1, status: "pending", attempts: [] },
  ],
  events: [
    { type: "step_invalidated", stepKey: "check", at: openedAt, round: 1, attempt: 1 },
    { type: "step_succeeded", stepKey: "check", at: openedAt, round: 2, attempt: 2 },
    { type: "gate_opened", stepKey: "accept", at: openedAt, round: 2, attempt: 2 },
  ],
};
const inspection: SmartTeamRunInspection = { status: "awaiting_acceptance", blockers: [], pendingGateKeys: ["accept"], queuedStepKeys: [] };
const task = { id: "task-1", shortId: "JT100231", title: "支付失败率治理", createdAt: "2026-11-17T02:00:00.000Z", dueAt: "2026-11-20T15:59:59.999Z", priority: 3, budgetCents: 68000 };
const props = { projectId: "project one", runId: "run-1", task, state, inspection, eligibleGateKeys: ["accept"], assigneeName: "张明", acceptanceCriteria: ["失败率必须低于阈值", `完整长标准 ${"逐窗口核验；".repeat(12)}`] };

function mockFetch(response: () => Promise<Response> = async () => Response.json({ ok: true })) {
  const fetch = vi.fn(response); vi.stubGlobal("fetch", fetch); return fetch;
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe("智能团队任务详情", () => {
  it("将业务验收标准与证据分开，默认显示摘要，按需查看完整内容", () => {
    const longCriterion = `失败率低于 0.5%，${"待核对观测口径；".repeat(16)}尾部条件不能遗漏`;
    render(<SmartTeamRunDetail {...props} acceptanceCriteria={["核对监控告警", longCriterion, "回滚脚本可执行", "补齐交接记录"]} />);
    const acceptance = screen.getByRole("region", { name: "验收" });
    const criteria = within(acceptance).getByRole("region", { name: "业务验收标准" });
    expect(within(criteria).getByText("核对监控告警")).toBeTruthy();
    expect(within(criteria).queryByText(/尾部条件不能遗漏|补齐交接记录/)).toBeNull();
    fireEvent.click(within(criteria).getByRole("button", { name: /查看全部.*标准/ }));
    expect(within(criteria).getByText(longCriterion)).toBeTruthy();
    expect(within(criteria).getByText("补齐交接记录")).toBeTruthy();
    const attached = within(acceptance).getByRole("region", { name: "本次已附证据" });
    expect(within(attached).getByText(/不代表测试或验收通过/)).toBeTruthy();
    expect(attached.textContent).not.toMatch(/✓|✔|v2/);
    fireEvent.click(within(attached).getByRole("button", { name: "查看证据版本" }));
    expect(within(attached).getByText(/v2 · 隔离测试环境/)).toBeTruthy();
    expect(within(attached).queryByText(/v1|obsolete|✓|✔/)).toBeNull();
  });

  it("无法识别业务标准时不以证据代替，并提供任务原文入口", () => {
    render(<SmartTeamRunDetail {...props} acceptanceCriteria={[]} />);
    const criteria = screen.getByRole("region", { name: "业务验收标准" });
    expect(within(criteria).getByText(/未能从任务描述辨认/)).toBeTruthy();
    expect(within(criteria).getByRole("link", { name: "查看任务原文" }).getAttribute("href")).toBe("/tasks/task-1");
    expect(within(criteria).queryByText("测试报告")).toBeNull();
  });
  it("以实际运行事件和当前证据绘制任务详情，不混入失效版本或声称已发布", () => {
    render(<SmartTeamRunDetail {...props} />);
    expect(screen.getByRole("heading", { name: /支付失败率治理/ })).toBeTruthy();
    expect(screen.getByText(/P0 · 负责人 张明 · 截止 11-20 · 预算 ¥680/)).toBeTruthy();
    const timeline = screen.getByRole("region", { name: "过程与证据" });
    expect(within(timeline).getByText("验证交付物 · 已完成")).toBeTruthy();
    const artifacts = screen.getByRole("region", { name: "交付物" });
    expect(within(artifacts).getByText(/v2 · 隔离测试环境/)).toBeTruthy();
    expect(within(artifacts).queryByText(/v1|obsolete/)).toBeNull();
    expect(screen.getByRole("link", { name: "查看流转" }).getAttribute("href")).toBe("/projects/project%20one/smart-teams?view=flow&run=run-1");
    expect(screen.getByText(/发布状态：未接入/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /部署|发布/ })).toBeNull();
  });
  it("仅在本人有权限且门禁仍待处理时显示审批操作", () => {
    const fetch = mockFetch();
    const view = render(<SmartTeamRunDetail {...props} eligibleGateKeys={[]} />);
    expect(screen.getByText(/当前账号没有此门禁的审批权限/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "通过验收" })).toBeNull();
    view.rerender(<SmartTeamRunDetail {...props} state={{ ...state, phase: "paused" }} />);
    expect(screen.queryByRole("button", { name: "通过验收" })).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
  it("通过时提交固定修订、轮次、尝试和门禁快照证据，成功后只刷新页面", async () => {
    const fetch = mockFetch();
    render(<SmartTeamRunDetail {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "通过验收" }));
    await waitFor(() => expect(nav.refresh).toHaveBeenCalledTimes(1));
    expect(fetch).toHaveBeenCalledWith("/api/projects/project%20one/smart-team-runs/run-1", expect.objectContaining({ method: "POST" }));
    const request = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(request[1].body))).toEqual({ type: "decide_gate", commandId: expect.any(String), expectedRevision: 9, stepKey: "accept", round: 2, attempt: 2, decision: "approve", reviewedEvidence: [evidence], outputs: [] });
    expect(screen.queryByRole("button", { name: /部署|发布/ })).toBeNull();
  });
  it("退回必须选择前序工序并填写非空理由，只允许实际前序", async () => {
    const fetch = mockFetch();
    render(<SmartTeamRunDetail {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "退回修改" }));
    const button = screen.getByRole("button", { name: "确认退回" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    const select = screen.getByRole("combobox", { name: "退回到前序工序" });
    expect(within(select).queryByRole("option", { name: "发布交接" })).toBeNull();
    fireEvent.change(select, { target: { value: "check" } });
    fireEvent.change(screen.getByRole("textbox", { name: "退回理由" }), { target: { value: "   " } });
    expect(button.disabled).toBe(true);
    fireEvent.change(screen.getByRole("textbox", { name: "退回理由" }), { target: { value: " 检查证据版本 " } });
    fireEvent.click(button);
    await waitFor(() => expect(nav.refresh).toHaveBeenCalledTimes(1));
    const request = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(request[1].body))).toMatchObject({ decision: "return", returnTo: "check", reason: "检查证据版本", reviewedEvidence: [evidence] });
  });
  it("展开交付物元数据与完整事件、区分历史失效与当前版本", () => {
    render(<SmartTeamRunDetail {...props} />);
    const timeline = screen.getByRole("region", { name: "过程与证据" });
    expect(within(timeline).queryByText(/原结果已失效/)).toBeNull();
    fireEvent.click(within(timeline).getByRole("button", { name: "查看全部事件" }));
    expect(within(timeline).getByText(/原结果已失效/)).toBeTruthy();
    const artifacts = screen.getByRole("region", { name: "交付物" });
    fireEvent.click(within(artifacts).getByRole("button", { name: /测试与独立评审/ }));
    expect(within(artifacts).getByText(/evidence-test-2/)).toBeTruthy();
    expect(within(artifacts).queryByText(/obsolete/)).toBeNull();
  });
  it("网络结果不明时用同一编号和原快照重试", async () => {
    const fetch = mockFetch();
    fetch.mockRejectedValueOnce(new Error("no response"));
    render(<SmartTeamRunDetail {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "通过验收" }));
    expect((await screen.findByRole("alert")).textContent).toContain("请用相同内容重试");
    fireEvent.click(screen.getByRole("button", { name: "通过验收" }));
    await waitFor(() => expect(nav.refresh).toHaveBeenCalledTimes(1));
    expect(fetch.mock.calls[0]).toEqual(fetch.mock.calls[1]);
  });
  it("提交失败提示并保留输入，非最终门禁发送空输出由服务端生成凭证", async () => {
    const fetch = mockFetch(async () => Response.json({ ok: false, error: "门禁已更新，请刷新重试" }, { status: 409 }));
    const another: SmartTeamRun = { ...state, definition: { ...state.definition, steps: state.definition.steps.map((step) => {
      if (step.key !== "accept") return step;
      const { key, kind, roleKey, dependsOn, inputs } = step;
      return { key, kind, ...(roleKey && { roleKey }), dependsOn, inputs, name: "方案评审", outputs: ["approval-receipt"] };
    }) } };
    render(<SmartTeamRunDetail {...props} state={another} inspection={{ ...inspection, status: "awaiting_gate" }} />);
    fireEvent.click(screen.getByRole("button", { name: "通过门禁" }));
    expect((await screen.findByRole("alert")).textContent).toContain("门禁已更新");
    expect(nav.refresh).not.toHaveBeenCalled();
    const request = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(request[1].body))).toMatchObject({ outputs: [] });
  });
});


describe("派发 Markdown 的业务验收标准展示投影", () => {
  const prefix = "## 目标\n\n验证回滚\n\n## 范围\n\n- 测试环境";

  it("按真实派发段读取全部内容，保持多行与边界字符", () => {
    const long = "监控误报率低于 0.05%。".repeat(30);
    const markdown = `${prefix}\n\n## 验收标准\n\n- ${long}\n保留说明：只计算测试窗口\n- 核对 <0.5% 与 0.50% 的实际边界`;
    expect(readModel.readSmartTeamAcceptanceCriteria(markdown.replaceAll("\n", "\r\n"))).toEqual([
      `${long}\n保留说明：只计算测试窗口`, "核对 <0.5% 与 0.50% 的实际边界",
    ]);
  });

  it("不识别代码围栏、HTML 块、引用或嵌套列表中的伪标题", () => {
    const fakePrefix = `${prefix}\n\n\`\`\`md\n## 验收标准\n\n- 伪造代码\n\`\`\`\n\n<!--\n\n## 验收标准\n\n- 伪造注释\n\n-->\n> ## 验收标准\n> - 伪造引用\n  ## 验收标准\n  - 伪造嵌套标题`;
    expect(readModel.readSmartTeamAcceptanceCriteria(`${fakePrefix}\n\n## 验收标准\n\n- 真实业务标准`)).toEqual(["真实业务标准"]);
    expect(readModel.readSmartTeamAcceptanceCriteria(fakePrefix)).toEqual([]);
  });

  it("遇重复真标题、未闭合围栏或异常结构时不猜测、不截断", () => {
    const inputs = [
      `${prefix}\n\n## 验收标准\n\n- 先出现\n\n## 验收标准\n\n- 后出现`,
      `${prefix}\n\n\`\`\`md\n## 验收标准\n\n- 不该被读取`,
      `${prefix}\n\n## 验收标准\n\n- 标准\n\n## 备注\n\n- 非业务信息`,
      "## 验收标准\n\n- 非派发的自由编辑内容",
    ];
    for (const markdown of inputs) expect(readModel.readSmartTeamAcceptanceCriteria(markdown)).toEqual([]);
  });
});
