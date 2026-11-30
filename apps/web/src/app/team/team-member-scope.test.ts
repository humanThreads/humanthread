import { describe, expect, it } from "vitest";
import {
  TEAM_ALL_PROJECTS,
  resolveTeamProjectScope,
  spaceMemberManagementHref,
  teamMemberProjectRoles,
  teamProjectMemberIds,
  teamProjectOnlyMemberCount,
  teamProjectScopeOptions,
} from "./team-member-scope";
import type { SpaceProjectMembers } from "../../lib/workbench/workbench-project-members";

const projects: SpaceProjectMembers[] = [
  {
    id: "project_humanthread",
    name: "humanthread",
    members: [
      { userId: "user_1", name: "caotingyi", role: "owner" },
      { userId: "user_2", name: "协作成员", role: "member" },
    ],
  },
  {
    id: "project_seedsea",
    name: "seedsea",
    members: [{ userId: "user_1", name: "caotingyi", role: "manager" }],
  },
  {
    id: "project_disaster",
    name: "disaster",
    members: [{ userId: "user_3", name: "只在此项目", role: "viewer" }],
  },
];

describe("team member project scope", () => {
  it("keeps an unknown or missing project scope on the union view", () => {
    expect(resolveTeamProjectScope(projects, null)).toBe(TEAM_ALL_PROJECTS);
    expect(resolveTeamProjectScope(projects, "")).toBe(TEAM_ALL_PROJECTS);
    expect(resolveTeamProjectScope(projects, "project_missing")).toBe(TEAM_ALL_PROJECTS);
    expect(resolveTeamProjectScope(projects, "project_seedsea")).toBe("project_seedsea");
  });

  it("lists each project with its own member count", () => {
    expect(teamProjectScopeOptions(projects)).toEqual([
      { id: "project_humanthread", name: "humanthread", memberCount: 2 },
      { id: "project_seedsea", name: "seedsea", memberCount: 1 },
      { id: "project_disaster", name: "disaster", memberCount: 1 },
    ]);
  });

  it("narrows the member list to one project and returns null for the union view", () => {
    expect(teamProjectMemberIds(projects, TEAM_ALL_PROJECTS)).toBeNull();
    expect([...teamProjectMemberIds(projects, "project_disaster")!]).toEqual(["user_3"]);
    expect([...teamProjectMemberIds(projects, "project_humanthread")!]).toEqual(["user_1", "user_2"]);
  });

  it("reports which projects a member belongs to, with the role held in each", () => {
    expect(teamMemberProjectRoles(projects, "user_1")).toEqual([
      { projectId: "project_humanthread", projectName: "humanthread", role: "owner" },
      { projectId: "project_seedsea", projectName: "seedsea", role: "manager" },
    ]);
    expect(teamMemberProjectRoles(projects, "user_3")).toEqual([
      { projectId: "project_disaster", projectName: "disaster", role: "viewer" },
    ]);
    expect(teamMemberProjectRoles(projects, "user_missing")).toEqual([]);
  });

  it("counts people who are only in some of the space's projects", () => {
    expect(teamProjectOnlyMemberCount(projects)).toBe(3);
    expect(teamProjectOnlyMemberCount([projects[0]!])).toBe(0);
    expect(teamProjectOnlyMemberCount([
      { id: "a", name: "A", members: [{ userId: "user_1", name: "同一人", role: "owner" }] },
      { id: "b", name: "B", members: [{ userId: "user_1", name: "同一人", role: "member" }] },
    ])).toBe(0);
  });

  it("sends company spaces to their own member page, the union view to the chooser, and personal spaces nowhere", () => {
    expect(spaceMemberManagementHref({ companyId: "company_20260525154213_2dc7ba4b", ownerType: "company" })).toBe("/companies/company_20260525154213_2dc7ba4b/members");
    expect(spaceMemberManagementHref({ companyId: null, ownerType: null })).toBe("/settings/companies?intent=members");
    expect(spaceMemberManagementHref({ companyId: null, ownerType: "personal" })).toBeNull();
  });
});
