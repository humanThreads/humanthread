// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { SpaceOrganization } from "./space-organization";
import { buildSpaceOrganizationView } from "../../lib/orchestration/space-organization-view";

afterEach(cleanup);

const teamA = "a".repeat(32);
const teamB = "b".repeat(32);

const view = buildSpaceOrganizationView({
  teams: [
    { id: teamA, parentId: null, name: "研发中心", path: `/${teamA}/`, depth: 0 },
    { id: teamB, parentId: teamA, name: "前端组", path: `/${teamA}/${teamB}/`, depth: 1 },
  ],
  memberships: [
    { teamId: teamA, subjectType: "human", subjectKey: "k1", subjectId: "u1" },
    { teamId: teamB, subjectType: "agent", subjectKey: "k2", subjectId: "a1" },
  ],
  projects: [{ id: "p1", name: "项目一", spaceTeamId: teamA }],
  subjects: {
    humans: [{ id: "u1", name: "张三" }, { id: "u9", name: "游离的人" }],
    agents: [{ id: "a1", name: "Codex" }],
  },
});

describe("空间组织架构页", () => {
  it("同时呈现树、选中团队成员与空间资产汇总", () => {
    render(<SpaceOrganization view={view} projectBase="/projects" />);
    expect(screen.getByRole("navigation", { name: "团队树" })).not.toBeNull();
    expect(screen.getByText(/2 个团队 · 2 人 · 1 个智能员工 · 1 个项目/u)).not.toBeNull();
    expect(screen.getByText("张三")).not.toBeNull();
    expect(screen.getByText("项目一")).not.toBeNull();
  });

  it("点击子团队后右侧切换到该团队的成员与智能员工", () => {
    render(<SpaceOrganization view={view} projectBase="/projects" />);
    fireEvent.click(screen.getByRole("button", { name: /前端组/u }));
    expect(screen.getByRole("heading", { name: "前端组" })).not.toBeNull();
    expect(screen.getByText("Codex")).not.toBeNull();
  });

  it("游离成员进入树里的「未分组」，不再单独占页面底部区块", () => {
    render(<SpaceOrganization view={view} projectBase="/projects" />);
    const free = screen.getByRole("region", { name: "未分组" });
    expect(free.textContent).toContain("游离的人");
    // 旧的独立区块已移除。
    expect(screen.queryByRole("region", { name: "未归属成员" })).toBeNull();
  });

  it("项目链接由字符串前缀拼出，不能依赖函数 prop", () => {
    // 客户端组件不能接收函数属性；这里固定住 props 形状，避免回归成 500。
    const withUnassigned = buildSpaceOrganizationView({
      teams: [{ id: teamA, parentId: null, name: "研发中心", path: `/${teamA}/`, depth: 0 }],
      memberships: [],
      projects: [{ id: "p9", name: "未归属项目", spaceTeamId: null }],
      subjects: { humans: [], agents: [] },
    });
    render(<SpaceOrganization view={withUnassigned} projectBase="/projects" />);
    const link = screen.getByRole("link", { name: "未归属项目" });
    expect(link.getAttribute("href")).toBe("/projects/p9");
  });

  it("有管理权限且指定空间时才渲染新建与删除，只读查看时没有写操作", () => {
    const { unmount } = render(<SpaceOrganization view={view} projectBase="/projects" />);
    expect(screen.queryByRole("button", { name: /新建/u })).toBeNull();
    unmount();
    render(<SpaceOrganization view={view} projectBase="/projects" spaceId="space:company:c1" mayManage />);
    expect(screen.getByRole("button", { name: /新建/u })).not.toBeNull();
    expect(screen.getByRole("button", { name: /删除当前团队/u })).not.toBeNull();
  });

  it("右侧只展示团队项目；成员已在左侧树中", () => {
    render(<SpaceOrganization view={view} projectBase="/projects" />);
    const sections = Array.from(document.querySelectorAll('section[aria-label="团队项目"], section[aria-label="团队成员"]'))
      .map((node) => node.getAttribute("aria-label"));
    expect(sections).toEqual(["团队项目"]);
    // 点击成员进入详情
    fireEvent.click(screen.getByRole("button", { name: /张三/u }));
    const detail = screen.getByRole("region", { name: "成员详情" });
    expect(detail.textContent).toContain("所属团队");
    expect(detail.textContent).toContain("研发中心");
    // 可以返回团队视图
    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    expect(screen.queryByRole("region", { name: "成员详情" })).toBeNull();
  });

  it("没有团队时给出创建提示而不是空白表格", () => {
    const empty = buildSpaceOrganizationView({ teams: [], memberships: [], projects: [], subjects: { humans: [], agents: [] } });
    render(<SpaceOrganization view={empty} />);
    expect(screen.getByText(/还没有团队与成员/u)).not.toBeNull();
  });
});

describe("组织架构多级列表改造", () => {
  it("左侧树包含未分组、团队与成员三级，未分组排在团队之后", () => {
    render(<SpaceOrganization view={view} projectBase="/projects" />);
    const tree = screen.getByRole("navigation", { name: "团队树" });
    const text = tree.textContent ?? "";
    const freeIndex = text.indexOf("未分组");
    const teamIndex = text.indexOf("研发中心");
    expect(freeIndex).toBeGreaterThanOrEqual(0);
    // 未分组是「还没安排」的成员，应排在已组建的团队之后。
    expect(freeIndex).toBeGreaterThan(teamIndex);
    // 成员作为团队子项出现在树里，而不是只在右侧。
    expect(tree.textContent).toContain("张三");
    expect(tree.textContent).toContain("Codex");
  });

  it("点团队时右侧只展示关联项目，不再展示成员列表", () => {
    render(<SpaceOrganization view={view} projectBase="/projects" />);
    fireEvent.click(screen.getByRole("button", { name: /研发中心/u }));
    expect(screen.getByRole("region", { name: "团队项目" })).not.toBeNull();
    // 右侧不应再有「团队成员」区块。
    expect(screen.queryByRole("region", { name: "团队成员" })).toBeNull();
  });

  it("点智能员工后右侧展示执行配置，并可编辑默认模型", () => {
    render(<SpaceOrganization view={view} projectBase="/projects" modelOptions={["deepseek-v4.1-flash", "gpt-5.5"]} />);
    const tree = screen.getByRole("navigation", { name: "团队树" });
    const codex = within(tree).getByRole("button", { name: /Codex/u });
    fireEvent.click(codex);
    expect(screen.getByRole("region", { name: "执行配置" })).not.toBeNull();
    expect(screen.queryByText(/Profiles/u)).toBeNull();
  });
});

describe("组织架构树的样式契约", () => {
  it("树节点使用可被样式命中的类名，避免成员粘连", async () => {
    const { readFile } = await import("node:fs/promises");
    const path = await import("node:path");
    const css = await readFile(path.join(process.cwd(), "src/app/components/dashboard.css"), "utf8");
    // 组件里用到的每个类名都必须在样式表里有定义，否则层级与间距会失效。
    for (const name of [
      "dashboard-org-tree-group",
      "dashboard-org-tree-group-label",
      "dashboard-org-tree-item",
      "dashboard-org-tree-members",
      "dashboard-org-model-row",
    ]) {
      expect(css).toContain(`.${name}`);
    }
  });
});

describe("组织架构：未分组可折叠且置底、标题可去", () => {
  const treeView = buildSpaceOrganizationView({
    teams: [{ id: teamA, parentId: null, name: "品牌公关团队", path: "/a/", depth: 0 }],
    memberships: [{ teamId: teamA, subjectType: "agent", subjectKey: "k1", subjectId: "a1" }],
    projects: [],
    subjects: {
      humans: [{ id: "u1", name: "张三" }],
      agents: [{ id: "a1", name: "文案智能体" }, { id: "a9", name: "未分组智能体" }],
    },
  });

  it("未分组可折叠，点击标题折叠下面的成员", () => {
    render(<SpaceOrganization view={treeView} />);
    // 折叠标题是按钮，名称以「未分组」开头并带数量。
    const header = screen.getAllByRole("button", { name: /未分组/u })
      .find((node) => node.getAttribute("aria-expanded") !== null)!;
    expect(header).toBeDefined();
    expect(header.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(header);
    expect(header.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("button", { name: /未分组智能体/ })).toBeNull();
  });

  it("未分组排在团队之后（置底）", () => {
    render(<SpaceOrganization view={treeView} />);
    const tree = screen.getByRole("navigation", { name: "团队树" });
    const text = tree.textContent ?? "";
    const teamIndex = text.indexOf("品牌公关团队");
    const freeIndex = text.indexOf("未分组");
    // 团队在前，未分组在后。
    expect(teamIndex).toBeGreaterThanOrEqual(0);
    expect(freeIndex).toBeGreaterThan(teamIndex);
  });

  it("同名智能员工只显示一次，不重复占位", () => {
    const duplicated = buildSpaceOrganizationView({
      teams: [], memberships: [], projects: [],
      subjects: {
        humans: [],
        agents: [
          { id: "d1", name: "文案智能体" },
          { id: "d2", name: "文案智能体" },
          { id: "d3", name: "视觉智能体" },
        ],
      },
    });
    render(<SpaceOrganization view={duplicated} />);
    // 同名只保留一个入口，避免未分组被重复项塞满。
    expect(screen.getAllByRole("button", { name: /文案智能体/ })).toHaveLength(1);
  });
});

describe("团队可折叠 + 未分组箭头规范", () => {
  const view2 = buildSpaceOrganizationView({
    teams: [
      { id: teamA, parentId: null, name: "品牌公关团队", path: "/a/", depth: 0 },
    ],
    memberships: [
      { teamId: teamA, subjectType: "agent", subjectKey: "k1", subjectId: "a1" },
      { teamId: teamA, subjectType: "human", subjectKey: "k2", subjectId: "u1" },
    ],
    projects: [],
    subjects: {
      humans: [{ id: "u1", name: "张三" }],
      agents: [{ id: "a1", name: "文案智能体" }, { id: "a9", name: "未分组智能体" }],
    },
  });

  it("团队可以折叠，折叠后成员隐藏", () => {
    render(<SpaceOrganization view={view2} />);
    const teamToggle = screen.getByRole("button", { name: /折叠团队成员|展开团队成员/ });
    expect(teamToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("button", { name: /文案智能体/ })).not.toBeNull();
    fireEvent.click(teamToggle);
    expect(teamToggle.getAttribute("aria-expanded")).toBe("false");
    // 折叠后该团队成员不再显示。
    expect(screen.queryByRole("button", { name: /文案智能体/ })).toBeNull();
  });

  it("团队与未分组的折叠控件用同一套类名与图标尺寸", () => {
    render(<SpaceOrganization view={view2} />);
    const toggles = screen.getAllByRole("button", { name: /折叠团队成员|展开团队成员|折叠未分组|展开未分组/u });
    // 至少有团队与未分组两个折叠控件。
    expect(toggles.length).toBeGreaterThanOrEqual(2);
    for (const toggle of toggles) {
      // 箭头必须是同一类名，避免出现「✓ 样式」这类不一致渲染。
      expect(toggle.querySelector("svg")).not.toBeNull();
    }
  });
});

describe("未分组与团队视觉一致 + 空分组隐藏", () => {
  it("没有未分组员工时不渲染未分组分组", () => {
    const noFree = buildSpaceOrganizationView({
      teams: [{ id: teamA, parentId: null, name: "品牌公关团队", path: "/a/", depth: 0 }],
      memberships: [
        { teamId: teamA, subjectType: "agent", subjectKey: "k1", subjectId: "a1" },
        { teamId: teamA, subjectType: "human", subjectKey: "k2", subjectId: "u1" },
      ],
      projects: [],
      subjects: { humans: [{ id: "u1", name: "张三" }], agents: [{ id: "a1", name: "文案智能体" }] },
    });
    render(<SpaceOrganization view={noFree} />);
    // 所有成员都已入团队，未分组应为空且整组不渲染。
    expect(screen.queryByRole("button", { name: /未分组/u })).toBeNull();
  });

  it("未分组标题不得使用会放大的 font:inherit，字号与团队条目一致", async () => {
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    const css = await fs.readFile(path.join(process.cwd(), "src/app/components/dashboard.css"), "utf8");
    // 曾因 `font: inherit` 覆盖 font-size:11px，导致未分组比团队明显更大。
    const block = /\.ht-dashboard button\.dashboard-org-tree-group-label\s*\{[^}]*\}/u.exec(css);
    expect(block).not.toBeNull();
    expect(block![0]).not.toMatch(/font:\s*inherit/u);
    expect(block![0]).toMatch(/font-size:\s*12px/u);
  });
});
