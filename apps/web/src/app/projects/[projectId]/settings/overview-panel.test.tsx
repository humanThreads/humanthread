// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ProjectConfigProgress } from "./overview-panel";

describe("ProjectConfigProgress", () => {
  it("renders the reviewed readiness list with counts and per-step actions", () => {
    const { container } = render(<ProjectConfigProgress steps={[
      { title: "项目 Loop 工作流", note: "2 个已启用绑定", href: "/projects/p1/settings?tab=loops", done: true },
      { title: "环境与凭证", note: "1 个环境项 · 版本 2", href: "/projects/p1/settings?tab=environment", done: false },
    ]} />);

    expect(screen.getByText("1 / 2 项已完成")).toBeTruthy();
    expect(container.querySelector(".dashboard-config-progress")).toBeTruthy();
    expect(container.querySelectorAll(".dashboard-config-progress li")).toHaveLength(2);
    expect(container.querySelector(".dashboard-config-progress li.is-done")).toBeTruthy();
    expect(screen.getByRole("link", { name: "查看" }).getAttribute("href")).toBe("/projects/p1/settings?tab=loops");
    expect(screen.getByRole("link", { name: "去配置" }).getAttribute("href")).toBe("/projects/p1/settings?tab=environment");
  });
});
