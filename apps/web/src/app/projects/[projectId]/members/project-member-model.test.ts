import { describe, expect, it } from "vitest";
import {
  ASSIGNABLE_PROJECT_MEMBER_ROLES,
  canRemoveProjectMember,
  isAssignableProjectMemberRole,
  projectMemberRoleLabel,
  projectMemberRosterNote,
} from "./project-member-model";

describe("project member model", () => {
  it("labels every role the platform can store", () => {
    expect(projectMemberRoleLabel("owner")).toBe("负责人");
    expect(projectMemberRoleLabel("manager")).toBe("项目经理");
    expect(projectMemberRoleLabel("maintainer")).toBe("维护者");
    expect(projectMemberRoleLabel("contributor")).toBe("协作成员");
    expect(projectMemberRoleLabel("member")).toBe("成员");
    expect(projectMemberRoleLabel("viewer")).toBe("只读成员");
    expect(projectMemberRoleLabel("custom")).toBe("custom");
  });

  it("offers only grantable roles and never hands out ownership", () => {
    expect([...ASSIGNABLE_PROJECT_MEMBER_ROLES]).toEqual(["maintainer", "contributor", "viewer"]);
    expect(isAssignableProjectMemberRole("maintainer")).toBe(true);
    expect(isAssignableProjectMemberRole("viewer")).toBe(true);
    expect(isAssignableProjectMemberRole("owner")).toBe(false);
    expect(isAssignableProjectMemberRole("member")).toBe(false);
  });

  it("keeps owner memberships out of the remove action", () => {
    expect(canRemoveProjectMember("owner")).toBe(false);
    expect(canRemoveProjectMember("maintainer")).toBe(true);
    expect(canRemoveProjectMember("viewer")).toBe(true);
  });

  it("explains implicit company-admin access only for company projects", () => {
    expect(projectMemberRosterNote("company_1")).toContain("公司 owner / admin");
    expect(projectMemberRosterNote(null)).toContain("个人空间");
  });
});
