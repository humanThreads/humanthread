// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { SmartTeamRun } from "@humanthread/orchestration-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SmartTeamWorkbench, type SmartTeamWorkbenchRun } from "./smart-team-workbench";

const router = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
const now = "2026-11-18T08:45:00Z";
const team = { id: "team-one", name: "SaaS 研发团队", version: 3, humanCount: 1, agentCount: 2 };
const other = { id: "team & two", name: "其他团队", version: 1, humanCount: 2, agentCount: 1 };
const url = "/projects/proj%2Fone/smart-teams";
const graph: SmartTeamRun["definition"] = {
  name: "团队定义", roles: [{ key: "dev", name: "开发", kind: "agent", memberIds: ["agent-1"] }, { key: "owner", name: "负责人", kind: "human", memberIds: ["human-1"] }],
  steps: [
    { key: "dev", name: "实现", kind: "agent", roleKey: "dev", dependsOn: [], inputs: [], outputs: ["change"] },
    { key: "accept", name: "验收", kind: "gate", roleKey: "owner", finalAcceptance: true, dependsOn: ["dev"], inputs: ["change"], outputs: [] },
  ],
};
function run(id: string, title: string, data: Partial<SmartTeamWorkbenchRun> = {}): SmartTeamWorkbenchRun {
  return {
    id, definitionId: team.id, task: { id: `task-${id}`, shortId: `JT-${id}`, title, createdAt: "2026-11-17T01:00:00Z", priority: 2 },
    inspection: { status: "awaiting_acceptance", blockers: [], queuedStepKeys: [], pendingGateKeys: ["accept"] },
    ownGateKeys: ["accept"],
    state: {
      schemaVersion: 1, version: 3, definition: graph, revision: 5, round: 1, phase: "active", receipts: [], reworkTargets: [],
      steps: [
        { key: "dev", round: 1, attempt: 1, status: "succeeded", attempts: [{ round: 1, attempt: 1, status: "succeeded", actorId: "agent-1", actorKind: "executor", openedAt: "2026-11-18T07:00:00Z", finishedAt: "2026-11-18T08:00:00Z", inputs: [], outputs: [] }] },
        { key: "accept", round: 1, attempt: 1, status: "waiting_gate", attempts: [{ round: 1, attempt: 1, status: "open", openedAt: "2026-11-18T08:00:00Z", inputs: [], outputs: [] }] },
      ],
      events: [{ type: "gate_opened", stepKey: "accept", at: "2026-11-18T08:00:00Z" }],
    },
    ...data,
  };
}
const props = { projectId: "proj/one", teams: [team, other], teamId: team.id, now, mayManage: true };
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe("智能团队工作台", () => {
  it("没有项目团队时可从空态浏览模板", () => {
    render(<SmartTeamWorkbench {...props} teams={[]} runs={[]} />);
    expect(screen.getByText("当前项目没有智能团队")).toBeTruthy();
    expect(screen.getByRole("link", { name: "浏览行业模板" }).getAttribute("href")).toBe(`${url}?view=templates`);
    expect(screen.queryByText("在途任务")).toBeNull();
  });

  it("从项目允许的团队切换到真实工作台 URL", () => {
    render(<SmartTeamWorkbench {...props} runs={[]} />);
    const selection = screen.getByRole("combobox", { name: "切换团队" });
    expect(within(selection).getAllByRole("option").map((item) => item.textContent)).toEqual(["SaaS 研发团队", "其他团队"]);
    fireEvent.change(selection, { target: { value: other.id } });
    expect(router.push).toHaveBeenCalledExactlyOnceWith(`${url}?view=workbench&team=team%20%26%20two`);
  });

  it("只聚合选中团队，自己的验收、证据与阻塞路径对准真实运行 ID", () => {
    const mine = run("r & 1", "支付失败率治理");
    const notMine = run("r2", "由其他人审核", { ownGateKeys: [] });
    const unrelated = run("x", "不在当前团队", { definitionId: other.id });
    const blocked = run("r3", "优惠券对账", { ownGateKeys: [], inspection: { status: "blocked", queuedStepKeys: [], pendingGateKeys: [], blockers: [{ stepKey: "dev", code: "executor_not_configured" }] } });
    const closed = run("r4", "已验收任务", { ownGateKeys: [], inspection: { status: "accepted", queuedStepKeys: [], pendingGateKeys: [], blockers: [] } });
    render(<SmartTeamWorkbench {...props} runs={[notMine, unrelated, blocked, mine, closed]} />);
    const stats = screen.getByRole("region", { name: "可见运行统计" });
    expect(within(stats).getByText("在途任务").previousElementSibling?.textContent).toBe("3");
    expect(within(stats).getByText("待我审批").previousElementSibling?.textContent).toBe("1");
    expect(within(stats).getByText("阻塞任务").previousElementSibling?.textContent).toBe("1");
    const todo = screen.getByRole("region", { name: "我的待办" });
    expect(within(todo).getByRole("link", { name: "去验收" }).getAttribute("href")).toBe(`${url}?view=detail&run=r%20%26%201`);
    expect(within(todo).getByRole("link", { name: "看证据" }).getAttribute("href")).toBe(`${url}?view=detail&run=r%20%26%201`);
    expect(within(todo).getByRole("link", { name: "去处理" }).getAttribute("href")).toBe(`${url}?view=flow&run=r3`);
    expect(within(todo).queryByText(/由其他人审核/)).toBeNull();
    expect(screen.queryByText(/不在当前团队/)).toBeNull();
    expect(screen.getByRole("link", { name: "＋ 添加团队成员" }).getAttribute("href")).toBe(`${url}?view=members&team=team-one`);
  });

  it("未配置执行器不呈现为运行或排队，也不伪造成本、预算、容量", () => {
    const record = run("blocked", "环境校验", { ownGateKeys: [], inspection: { status: "blocked", blockers: [{ stepKey: "dev", code: "executor_not_configured" }], pendingGateKeys: [], queuedStepKeys: [] } });
    record.state.steps[0] = { key: "dev", round: 1, attempt: 1, status: "queued", attempts: [] };
    render(<SmartTeamWorkbench {...props} runs={[record]} mayManage={false} />);
    expect(screen.getByText("当前没有运行或排队的智能体节点")).toBeTruthy();
    expect(screen.getByText("今日预算").nextElementSibling?.textContent).toBe("未上报");
    expect(screen.getByText("今日成本").previousElementSibling?.textContent).toBe("未上报");
    expect(screen.getByText("并发上限").nextElementSibling?.textContent).toBe("未上报");
    expect(screen.queryByRole("link", { name: /添加团队成员/ })).toBeNull();
    expect(within(screen.getByRole("region", { name: "今日成本分布" })).getAllByText("未上报")).toHaveLength(3);
    const trend = screen.getByRole("region", { name: "近 7 天并发使用" });
    expect(within(trend).getByText("暂无并发历史数据")).toBeTruthy();
    expect(within(trend).queryByRole("img")).toBeNull();
    expect(screen.queryByText(/¥/)).toBeNull();
  });

  it("人工接管不冒充智能体，只有有时间记录的已就绪队列才计算在队时长", () => {
    const queued = run("eligible", "队列节点", { ownGateKeys: [], inspection: { status: "running", blockers: [], pendingGateKeys: [], queuedStepKeys: ["dev"] } });
    queued.state.steps[0] = { key: "dev", round: 1, attempt: 1, status: "queued", attempts: [] };
    queued.state.events = [{ type: "step_queued", at: "2026-11-18T08:30:00Z", stepKey: "dev", attempt: 1, round: 1 }];
    const takeover = run("takeover", "人工接管节点", { ownGateKeys: [], inspection: { status: "running", blockers: [], pendingGateKeys: [], queuedStepKeys: [] } });
    takeover.state.steps[0] = { key: "dev", round: 1, attempt: 1, status: "running", assigneeId: "human-1", attempts: [{ round: 1, attempt: 1, status: "open", actorId: "human-1", actorKind: "human", openedAt: now, inputs: [], outputs: [] }] };
    render(<SmartTeamWorkbench {...props} runs={[queued, takeover]} />);
    const panel = screen.getByRole("region", { name: "智能体正在做什么" });
    expect(within(panel).getByText("排队中")).toBeTruthy();
    expect(within(panel).getAllByRole("article")).toHaveLength(1);
    expect(within(panel).queryByText(/人工接管节点/)).toBeNull();
    expect(screen.getByText("排队智能体平均已等待").nextElementSibling?.textContent).toBe("15 分钟");
    expect(within(panel).getByText("排队于 16:30").getAttribute("datetime")).toBe("2026-11-18T08:30:00Z");
  });

  it("显示真实智能体执行与既有事件；有下一批时明确计数及服务端链接", () => {
    const record = run("running", "退款流程优化", { ownGateKeys: [], inspection: { status: "running", blockers: [], pendingGateKeys: [], queuedStepKeys: [] } });
    record.state.steps[0] = { key: "dev", round: 1, attempt: 1, status: "running", attempts: [{ round: 1, attempt: 1, status: "open", actorId: "agent-1", actorKind: "executor", openedAt: "2026-11-18T08:22:00Z", inputs: [], outputs: [] }] };
    record.state.steps[1] = { key: "accept", round: 1, attempt: 1, status: "pending", attempts: [] };
    record.state.events = [{ type: "step_started", at: "2026-11-18T08:22:00Z", stepKey: "dev", actorId: "agent-1" }];
    const nextHref = `${url}?view=workbench&team=team-one&after=running`;
    render(<SmartTeamWorkbench {...props} runs={[record]} people={[{ id: "agent-1", name: "开发 C1" }]} hasMore nextHref={nextHref} />);
    const panel = screen.getByRole("region", { name: "智能体正在做什么" });
    expect(within(panel).getByText("开发 C1")).toBeTruthy();
    expect(within(panel).getByText("16:22:00")).toBeTruthy();
    expect(within(panel).getByRole("link", { name: "查看流转" }).getAttribute("href")).toBe(`${url}?view=flow&run=running`);
    const load = screen.getByRole("region", { name: "团队负载" });
    expect(within(load).getByText("计数仅限本批可见运行，不代表容量占比。")).toBeTruthy();
    expect(within(load).getByText("开发 C1").nextElementSibling?.textContent).toBe("1 项");
    expect(within(load).queryByRole("meter")).toBeNull();
    expect(within(load).queryByText(/满载|100%/)).toBeNull();
    expect(screen.getByText(/仅统计当前批可见运行/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "下一批运行" }).getAttribute("href")).toBe(nextHref);
  });
});
