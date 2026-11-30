import { describe, expect, it } from "vitest";
import {
  PROJECT_SETTINGS_PAGE_TITLE,
  projectGatewayManageHref,
  resolveProjectSettingsTab,
} from "./page";

describe("项目设置页", () => {
  it("uses the independent project settings title", () => {
    expect(PROJECT_SETTINGS_PAGE_TITLE).toBe("项目设置");
  });

  it("resolves only the remaining configuration tabs and defaults to overview", () => {
    expect(resolveProjectSettingsTab({})).toBe("overview");
    expect(resolveProjectSettingsTab({ tab: "gateway" })).toBe("gateway");
    expect(resolveProjectSettingsTab({ tab: "environment" })).toBe("environment");
    expect(resolveProjectSettingsTab({ tab: "workers" })).toBe("overview");
    expect(resolveProjectSettingsTab({ tab: "unknown" })).toBe("overview");
    // Removed tabs fall back to the overview instead of 404-ing on old links.
    expect(resolveProjectSettingsTab({ tab: "short-code" })).toBe("overview");
    expect(resolveProjectSettingsTab({ tab: "loops" })).toBe("overview");
    expect(resolveProjectSettingsTab({ tab: "onboarding" })).toBe("overview");
  });

  it("opens the exact bound gateway for the project", () => {
    expect(projectGatewayManageHref({
      companyId: "company_1",
      projectId: "project_1",
      gatewayGroupId: "a".repeat(32),
    })).toBe(`/api/companies/company_1/gateway-groups/launch?groupId=${"a".repeat(32)}&projectId=project_1`);
  });

  it("falls back to company gateway management when the project is not bound", () => {
    // 未绑定：落到聚合页的单公司视图（只读且带公司上下文），不再绕旧重定向。
    expect(projectGatewayManageHref({ companyId: "company_1", projectId: "project_1", gatewayGroupId: null }))
      .toBe("/gateways?company=company_1");
    expect(projectGatewayManageHref({ companyId: null, projectId: "project_1", gatewayGroupId: null })).toBeNull();
  });
});
