import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  SettingsLayout,
  getSettingsNavigation,
} from "./settings-layout";
import type { WorkbenchSettingsContext } from "../../lib/workbench/workbench-settings-context";

const context: WorkbenchSettingsContext = {
  user: {
    id: "user_1",
    name: "Caoty",
    email: "caoty@example.com",
    avatarUrl: null,
    status: "active",
  },
  companies: [
    {
      id: "company_1",
      name: "HumanThread",
      logoUrl: null,
      role: "owner",
      canManage: true,
    },
  ],
  isSiteAdmin: false,
};

describe("settings layout", () => {
  it("groups routes by personal, company and authorized platform scope", () => {
    const navigation = getSettingsNavigation({ ...context, isSiteAdmin: true });

    expect(navigation.map((group) => group.label)).toEqual([
      "个人",
      "公司",
      "平台",
    ]);
    expect(navigation[0]?.items.map((item) => item.href)).toEqual([
      "/settings/account",
      "/settings/security",
      "/settings/mcp",
    ]);
    expect(navigation[1]?.items.map((item) => item.href)).toEqual([
      "/settings/companies",
      "/gateways",
    ]);
    expect(navigation[2]?.items.map((item) => item.href)).toEqual([
      "/settings/admin",
    ]);
    expect(navigation.flatMap((group) => group.items).map((item) => item.href))
      .not.toContain("/settings/workers");
  });

  it("does not disclose platform settings to a non-site-admin", () => {
    const navigation = getSettingsNavigation(context);

    expect(navigation.map((group) => group.label)).toEqual(["个人", "公司"]);
    expect(navigation.flatMap((group) => group.items).map((item) => item.href))
      .not.toContain("/settings/admin");
  });

  it("renders a desktop navigation, one mobile trigger and children", () => {
    const markup = renderToStaticMarkup(
      createElement(
        SettingsLayout,
        { activeKey: "security", context },
        "安全设置正文",
      ),
    );

    expect(markup).toContain("设置总览");
    expect(markup).toContain("当前设置范围");
    expect(markup).toContain("安全设置正文");
    expect(markup).toContain('aria-current="page"');
    expect(markup).not.toContain("/settings/admin");
  });
});

describe("执行网关设置直达", () => {
  it("公司分组里直接给出执行网关入口，不再要求先进公司页", () => {
    const navigation = getSettingsNavigation(context);
    const companyItems = navigation.find((group) => group.label === "公司")?.items ?? [];

    expect(companyItems.map((item) => item.key)).toContain("gateways");
    expect(companyItems.find((item) => item.key === "gateways")?.href).toBe("/gateways");
    expect(companyItems.find((item) => item.key === "gateways")?.label).toBe("执行网关");
  });

  it("没有任何可管理公司时不渲染执行网关入口，避免点进空页", () => {
    const navigation = getSettingsNavigation({
      ...context,
      companies: [{ id: "company_2", name: "Delivery Lab", logoUrl: null, role: "member", canManage: false }],
    });
    const companyItems = navigation.find((group) => group.label === "公司")?.items ?? [];

    expect(companyItems.map((item) => item.key)).not.toContain("gateways");
    // 公司管理入口仍在：成员关系依然可查看。
    expect(companyItems.map((item) => item.key)).toContain("companies");
  });
});
