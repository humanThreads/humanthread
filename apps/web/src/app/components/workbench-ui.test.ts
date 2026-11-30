import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import {
  Callout,
  EmptyState,
  KpiCard,
  Panel,
  PageHeader,
  StatusPill,
  SegmentedControl,
  WorkbenchButton,
  getWorkbenchButtonClassName,
} from "./workbench-ui";

describe("workbench UI primitives", () => {
  it("generates 2026M10 glass button variants", () => {
    const primary = getWorkbenchButtonClassName({ variant: "primary" });
    const secondary = getWorkbenchButtonClassName({ variant: "secondary" });
    const danger = getWorkbenchButtonClassName({ variant: "danger" });

    expect(primary).toContain("dashboard-primary-button");
    expect(primary).not.toContain("bg-[#0969da]");
    expect(primary).not.toContain("hover:bg-[#0550ae]");
    expect(primary).not.toContain("text-white");
    expect(secondary).toContain("dashboard-secondary-button");
    expect(secondary).not.toContain("bg-white/60");
    expect(secondary).not.toContain("text-[#17233a]");
    expect(danger).toContain("dashboard-secondary-button--danger");
    expect(danger).not.toContain("text-[#cf222e]");
    expect(getWorkbenchButtonClassName({ size: "small" })).toContain("px-2.5");
  });

  it("renders panel, header, KPI, empty and callout components", () => {
    const markup = renderToStaticMarkup(
      createElement(
        "div",
        null,
        createElement(PageHeader, {
          title: "项目空间",
          subtitle: "项目上下文",
        }),
        createElement(Panel, { title: "项目列表" }, "内容"),
        createElement(KpiCard, {
          label: "当前任务",
          value: "3",
          caption: "今日窗口",
        }),
        createElement(EmptyState, {
          title: "暂无项目",
          description: "当前空间还没有可访问项目。",
        }),
        createElement(Callout, { title: "只读状态" }, "当前功能仅展示。"),
        createElement(StatusPill, { tone: "success" }, "已授权"),
        createElement(SegmentedControl, {
          items: [
            { key: "all", label: "全部", href: "/" },
            { key: "personal", label: "个人空间", href: "/?space=personal" },
          ],
          activeKey: "all",
        }),
        createElement(WorkbenchButton, { variant: "secondary" }, "返回"),
      ),
    );

    expect(markup).toContain("项目空间");
    expect(markup).toContain("暂无项目");
    expect(markup).toContain("已授权");
    expect(markup).toContain("个人空间");
    // Panels/KPIs/empty states now use the reviewed workbench classes.
    expect(markup).toContain("dashboard-view-panel");
    expect(markup).toContain("dashboard-stat");
    expect(markup).toContain("dashboard-empty");
  });

  it("maps status pills onto the reviewed dashboard-status tones", () => {
    const tones = {
      default: "dashboard-status--neutral",
      success: "dashboard-status--positive",
      danger: "dashboard-status--red",
      warning: "dashboard-status--amber",
      blue: "dashboard-status--blue",
    } as const;

    for (const [tone, expected] of Object.entries(tones)) {
      const markup = renderToStaticMarkup(
        createElement(StatusPill, { tone: tone as keyof typeof tones }, "状态"),
      );
      expect(markup).toContain("dashboard-status");
      expect(markup).toContain(expected);
    }
  });
});
