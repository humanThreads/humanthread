import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type {
  WorkbenchCompanySettingsContext,
  WorkbenchSettingsContext,
} from "../../lib/workbench/workbench-settings-context";
import { CompanySettingsLayout } from "./company-settings-layout";

const companyContext: WorkbenchCompanySettingsContext = {
  company: {
    id: "company_1",
    name: "HumanThread",
    slug: "humanthread",
    logoUrl: null,
    status: "active",
  },
  membership: {
    role: "member",
    canManageProfile: false,
    canManageMembers: false,
    canManageIntegrations: false,
    canTransferOwnership: false,
  },
};

const companies: WorkbenchSettingsContext["companies"] = [
  {
    id: "company_1",
    name: "HumanThread",
    logoUrl: null,
    role: "member",
    canManage: false,
  },
  {
    id: "company_2",
    name: "Delivery Lab",
    logoUrl: null,
    role: "admin",
    canManage: true,
  },
];

describe("company settings layout", () => {
  it("keeps company identity, role and switch targets explicit", () => {
    const markup = renderToStaticMarkup(
      createElement(
        CompanySettingsLayout,
        {
          activeKey: "overview",
          context: companyContext,
          companies,
        },
        "公司正文",
      ),
    );

    expect(markup).toContain("HumanThread");
    expect(markup).toContain("member");
    expect(markup).toContain("/companies/company_1");
    expect(markup).toContain("/companies/company_2");
    expect(markup).toContain("公司正文");
    expect(markup).not.toContain("/companies/company_1/integrations");
  });

  it("does not expose legacy company Worker or company image management entries", () => {
    const markup = renderToStaticMarkup(
      createElement(
        CompanySettingsLayout,
        {
          activeKey: "gateways",
          context: {
            ...companyContext,
            membership: { ...companyContext.membership, role: "admin", canManageIntegrations: true },
          },
          companies,
        },
        "网关正文",
      ),
    );

    expect(markup).not.toContain("Linux Worker");
    expect(markup).not.toContain("Worker 镜像");
    expect(markup).not.toContain("/companies/company_1/workers");
    expect(markup).not.toContain("/companies/company_1/worker-images");
    expect(markup).toContain("执行网关");
    // 侧栏必须指向真正可写的运维页；旧 /gateways 现在只做只读重定向。
    expect(markup).toContain("/companies/company_1/gateway-operations");
    expect(markup).not.toContain("/companies/company_1/gateways");
    expect(markup).toContain("aria-current=\"page\"");
  });

  it("adds a company gateway entry without exposing it to regular members", () => {
    const adminMarkup = renderToStaticMarkup(
      createElement(CompanySettingsLayout, {
        activeKey: "gateways",
        context: {
          ...companyContext,
          membership: { ...companyContext.membership, role: "admin", canManageIntegrations: true },
        },
        companies,
      }, "网关正文"),
    );
    const memberMarkup = renderToStaticMarkup(
      createElement(CompanySettingsLayout, {
        activeKey: "overview",
        context: companyContext,
        companies,
      }, "概览正文"),
    );

    expect(adminMarkup).toContain("执行网关");
    expect(adminMarkup).toContain("/companies/company_1/gateway-operations");
    expect(adminMarkup).toContain("网关正文");
    expect(memberMarkup).not.toContain("/companies/company_1/gateway-operations");
  });
});
