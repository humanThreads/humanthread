import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PROJECT_MEMBER_PAGE_TITLE, resolveProjectSpaceLabel, spaceMembersOutsideProject } from "./page";
import { projectMemberRoleLabel } from "./project-member-model";
import type { SpaceProjectMembers } from "../../../../lib/workbench/workbench-project-members";

const spaceProjects: SpaceProjectMembers[] = [
  {
    id: "project_humanthread",
    name: "humanthread",
    members: [
      { userId: "user_1", name: "caotingyi", role: "owner" },
      { userId: "user_2", name: "只在主项目", role: "member" },
    ],
  },
  {
    id: "project_seedsea",
    name: "seedsea",
    members: [
      { userId: "user_1", name: "caotingyi", role: "owner" },
      { userId: "user_3", name: "只在 seedsea", role: "viewer" },
    ],
  },
  {
    id: "project_disaster",
    name: "disaster",
    members: [{ userId: "user_3", name: "只在 seedsea", role: "manager" }],
  },
];

describe("project member page", () => {
  it("keeps its reviewed page title", () => {
    expect(PROJECT_MEMBER_PAGE_TITLE).toBe("项目成员");
  });

  it("translates project roles without inventing new ones", () => {
    expect(projectMemberRoleLabel("owner")).toBe("负责人");
    expect(projectMemberRoleLabel("manager")).toBe("项目经理");
    expect(projectMemberRoleLabel("maintainer")).toBe("维护者");
    expect(projectMemberRoleLabel("member")).toBe("成员");
    expect(projectMemberRoleLabel("viewer")).toBe("只读成员");
    expect(projectMemberRoleLabel("custom")).toBe("custom");
  });

  it("lists space people who are not part of this project", () => {
    expect(spaceMembersOutsideProject(spaceProjects, "project_humanthread", ["user_1", "user_2"])).toEqual([
      { userId: "user_3", name: "只在 seedsea", projects: ["seedsea", "disaster"] },
    ]);
  });

  it("never reports this project's own roster as people outside the project", () => {
    expect(spaceMembersOutsideProject(spaceProjects, "project_humanthread", ["user_1"])).toEqual([
      { userId: "user_3", name: "只在 seedsea", projects: ["seedsea", "disaster"] },
    ]);
  });

  it("returns nothing when every space member already belongs to the project", () => {
    expect(spaceMembersOutsideProject(spaceProjects, "project_humanthread", ["user_1", "user_2", "user_3"])).toEqual([]);
  });

  it("names the project's own space instead of the globally selected one", () => {
    const filters = [
      { companyId: null, label: "全部" },
      { companyId: "company_gelsang", label: "Gelsang" },
      { companyId: "company_yoyo", label: "yoyo" },
    ];

    expect(resolveProjectSpaceLabel({ companyId: "company_yoyo", ownerType: "company", spaceFilters: filters })).toBe("yoyo");
    expect(resolveProjectSpaceLabel({ companyId: "company_missing", ownerType: "company", spaceFilters: filters })).toBe("所属空间");
    expect(resolveProjectSpaceLabel({ companyId: null, ownerType: "personal", spaceFilters: filters })).toBe("个人空间");
    expect(resolveProjectSpaceLabel({ companyId: null, ownerType: null, spaceFilters: filters })).toBe("所属空间");
  });

  it("shows this project's own roster without linking out to sibling projects", () => {
    const source = readFileSync(new URL("./page.tsx", import.meta.url), "utf8");
    const manager = readFileSync(new URL("./project-member-manager.tsx", import.meta.url), "utf8");
    const actions = readFileSync(new URL("./project-member-actions.tsx", import.meta.url), "utf8");

    expect(source).not.toContain("同空间项目");
    expect(source).not.toContain("独立成员列表");
    expect(source).not.toContain("dashboard-settings-table");
    expect(source).toContain("ProjectMemberRoster");
    expect(source).toContain("ProjectMemberActions");
    // Page-level actions belong in the shell header, not inside the section header.
    expect(source).toContain("actions={<ProjectMemberActions");
    expect(manager).not.toContain("dashboard-decision-actions");
    expect(manager).toContain("dashboard-project-member-list");
    expect(manager).toContain("确认移除");
    expect(actions).toContain("添加成员");
    expect(actions).toContain("空间成员");
  });

  it("only surfaces other-project members when such people actually exist", () => {
    const source = readFileSync(new URL("./page.tsx", import.meta.url), "utf8");

    expect(source).toContain("otherSpaceMembers.length > 0");
    expect(source).not.toContain("当前空间的其他项目没有额外成员");
  });
});
