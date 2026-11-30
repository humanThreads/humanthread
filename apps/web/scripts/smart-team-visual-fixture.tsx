import { createRoot } from "react-dom/client";
import type { SmartTeamDefinition, SmartTeamDraft, SmartTeamMemberOption, SmartTeamRun, SmartTeamRunInspection, SmartTeamTemplateSummary } from "@humanthread/orchestration-core";
import { SmartTeamTemplates } from "../src/app/components/smart-teams/smart-team-templates";
import { SmartTeamDispatch } from "../src/app/components/smart-teams/smart-team-dispatch";
import { SmartTeamFlow } from "../src/app/components/smart-teams/smart-team-flow";
import { SmartTeamRunDetail } from "../src/app/components/smart-teams/smart-team-run-detail";
import { SmartTeamWorkbench } from "../src/app/components/smart-teams/smart-team-workbench";

const query = new URLSearchParams(location.search);
const screen = query.get("screen") ?? "03";
const root = createRoot(document.querySelector<HTMLDivElement>("#root")!);
const projectId = "fixture-project";
// Definitions come from the real package; the fixture server serializes them rather than bundling server dependencies.
type FixtureRun = { state: SmartTeamRun; inspection: SmartTeamRunInspection; now: string; runId: string; assigneeName: string;
  task: { id: string; shortId: string; title: string; createdAt: string; priority: number; dueAt: string; budgetCents: number } };
const fixture = await fetch("/visual-template-data").then((r) => r.json()) as {
  templates: { summary: SmartTeamTemplateSummary; definition: SmartTeamDefinition }[];
  run: FixtureRun;
  workbenchRuns: FixtureRun[];
};
const options: SmartTeamMemberOption[] = [
  { id: "1".repeat(32), kind: "human", name: "张明", ready: true },
  ...["产品 · 小P", "架构 · 阿架构", "开发 · C1", "开发 · C2", "测试 · 小T", "评审 · 老R", "开发 · C3"].map((name, index) =>
    ({ id: (index + 2).toString().repeat(32), kind: "agent" as const, name, ready: false })),
];
const definition = structuredClone(fixture.templates.find(({ summary }) => summary.id === "saas")!.definition);
const members = { product: [2], architect: [3], developer: [4, 5], tester: [6], reviewer: [7], owner: [1] } as Record<string, number[]>;
for (const role of definition.roles) role.memberIds = (members[role.key] ?? []).map((value) => String(value).repeat(32));
const team: SmartTeamDraft = { id: "a".repeat(32), revision: 4, publishedVersion: 3, definition };
const acceptanceCriteria = ["压测：支付失败率 < 0.5%", "重试、降级与监控告警证据齐全", "回滚脚本在测试环境验证"];
if (screen === "03") {
  root.render(<div data-visual-ready={screen} style={{ height: "100%", overflow: "hidden" }}><SmartTeamTemplates projectId={projectId} projectName="Gelsang 支付" teamCount={2} mayManage templates={fixture.templates} /></div>);
} else if (screen === "05") {
  root.render(<div data-visual-ready={screen} style={{ height: "100%", overflow: "hidden" }}><SmartTeamDispatch projectId={projectId} projectName="Gelsang 支付" mayDispatch
    teams={[{ id: team.id, name: definition.name, version: 3, ready: false, roleNames: definition.roles.map((role) => role.name),
      workflowPreview: definition.steps.map(({ name, kind }) => ({ name, kind })) }]}
    milestones={[{ id: "fixture-november", name: "2026 / 11月" }]} initialDraft={{ teamId: team.id, milestoneId: "fixture-november", title: "支付失败率治理",
      objective: "把支付失败率降到 0.5% 以下，11 月 20 日前提交人工验收。",
      scope: "支付重试与退避\n异步降级开关\n失败率监控与告警", acceptanceCriteria: acceptanceCriteria.join("\n"), priority: 3, budget: "680", dueAt: "2026-11-20" }} /></div>);
} else if (screen === "07") {
  root.render(<div data-visual-ready={screen} style={{ height: "100%", overflow: "hidden" }}><SmartTeamWorkbench projectId={projectId} mayManage
    teamId={team.id} teams={[{ id: team.id, name: definition.name, version: 3, humanCount: 1, agentCount: 6 }]}
    runs={fixture.workbenchRuns.map((run) => ({ ...run, id: run.runId, definitionId: team.id, ownGateKeys: run.inspection.pendingGateKeys }))}
    people={options} now={fixture.run.now} /></div>);
} else if (screen === "06" || screen === "08") {
  root.render(<div data-visual-ready={screen} style={{ height: "100%", overflow: "hidden" }}>{screen === "06"
    ? <SmartTeamFlow projectId={projectId} {...fixture.run} people={options} mayOperate />
    : <SmartTeamRunDetail projectId={projectId} {...fixture.run} eligibleGateKeys={fixture.run.inspection.pendingGateKeys} acceptanceCriteria={acceptanceCriteria} />}</div>);
} else {
  const designerPath = "/src/app/components/smart-teams/smart-team-designer.tsx";
  const { SmartTeamDesigner } = await import(/* @vite-ignore */ designerPath);
  root.render(<div data-visual-ready={screen} style={{ height: "100%", overflow: "hidden" }}><SmartTeamDesigner projectId={projectId} projectName="Gelsang 支付" team={team} options={options} mayManage initialView={screen === "09" ? "members" : "designer"} /></div>);
}
