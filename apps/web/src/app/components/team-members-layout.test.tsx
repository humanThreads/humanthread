// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { TeamSmartTeamNavigation } from "./team-smart-team-navigation";

afterEach(cleanup);

const projects = [{ id: "p1_team", name: "隔离支付项目", smartTeamCount: 1 }];
const actions = {
  showCreate: true,
  createHref: "/templates#industry-team-templates",
  emptyHint: "还没有团队。",
  aiStaffHint: "AI 员工在「团队 → 成员与角色 → 添加智能体」里绑定。",
  blockedHint: "需要项目负责人权限。",
};

describe("团队精选与未就绪信息不再挤在成员面板顶部", () => {
  it("团队页不再把 AI 员工指引堆在区块顶部作为独立说明段", () => {
    render(<TeamSmartTeamNavigation projects={projects} teams={[]} actions={actions} />);
    // The guidance belongs where the action is, not as a third banner.
    expect(screen.queryByText(/AI 员工在「团队 → 成员与角色 → 添加智能体」里绑定。/)).toBeNull();
  });

  it("没有团队时仍给出创建指引，不丢失可发现性", () => {
    render(<TeamSmartTeamNavigation projects={projects} teams={[]} actions={actions} />);
    expect(screen.getByRole("link", { name: /新建团队/ })).not.toBeNull();
  });
});

describe("成员面板不再把未就绪提示塞进选择框区域", () => {
  const designer = readFileSync(resolve(process.cwd(), "src/app/components/smart-teams/smart-team-designer.tsx"), "utf8");

  it("未就绪原因不渲染在候选选择框上方的提示区", () => {
    // The status block must not sit between the executor select and the role cards.
    const selectBlock = designer.indexOf("{candidateLabel}</span>");
    const statusBlock = designer.indexOf('role="status"');
    const roleCards = designer.indexOf("从团队角色开始（决定职责与工序门禁）");
    expect(selectBlock).toBeGreaterThan(-1);
    expect(statusBlock).toBeGreaterThan(-1);
    expect(roleCards).toBeGreaterThan(-1);
    // Status is no longer sandwiched between the select and the role cards.
    expect(statusBlock > selectBlock && statusBlock < roleCards).toBe(false);
  });

  it("未就绪原因仍必须可见，且带修复入口，不能静默隐藏", () => {
    expect(designer).toContain("agentReadiness.reason");
    expect(designer).toContain("agentFixHref");
    expect(designer).toContain('data-agent-readiness="not-ready"');
  });
});
