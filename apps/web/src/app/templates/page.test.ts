import { describe, expect, it } from "vitest";
import {
  DEVELOPMENT_TEMPLATE_CATEGORY_TABS,
  dynamic,
  TEMPLATES_PAGE_SECTION_TITLES,
} from "./page";
import { WORKBENCH_NAV_ITEMS } from "../components/workbench-nav";

describe("Templates page", () => {
  it("forces dynamic rendering", () => {
    expect(dynamic).toBe("force-dynamic");
  });

  it("is registered in the workbench navigation", () => {
    expect(
      WORKBENCH_NAV_ITEMS.find((item) => item.key === "templates"),
    ).toMatchObject({
      href: "/templates",
      label: "模板库",
      key: "templates",
    });
  });

  it("retires the Loop market and keeps only industry team templates", () => {
    expect(TEMPLATES_PAGE_SECTION_TITLES).toEqual([]);
    expect(DEVELOPMENT_TEMPLATE_CATEGORY_TABS).toEqual([]);
  });
});
