// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { DispatchDock } from "./dispatch-dock";

afterEach(cleanup);

const teams = [
  { id: "t1", name: "SaaS 研发团队", projectId: "p1", projectName: "humanthread", publishedVersion: 2 },
  { id: "t2", name: "内容运营团队", projectId: "p2", projectName: "seedsea", publishedVersion: 1 },
];

describe("派发悬浮窗", () => {
  it("默认收起，只显示一个可点开的入口，不遮挡工作区", () => {
    render(<DispatchDock teams={teams} />);
    expect(screen.getByRole("button", { name: /派发/ })).not.toBeNull();
    // 收起时是一个圆形入口，不渲染面板或团队列表
    expect(screen.queryByRole("region", { name: "派发悬浮窗" })).toBeNull();
    expect(screen.queryByRole("navigation", { name: "派发选择团队" })).toBeNull();
  });

  it("点开后按团队列出派发入口，链接带上团队与项目上下文", () => {
    render(<DispatchDock teams={teams} />);
    fireEvent.click(screen.getByRole("button", { name: /派发/ }));
    const nav = screen.getByRole("navigation", { name: "派发选择团队" });
    const links = Array.from(nav.querySelectorAll("a")).map((link) => [link.textContent, link.getAttribute("href")]);
    expect(links).toEqual([
      ["SaaS 研发团队humanthread · 已发布 v2", "/projects/p1/smart-teams?view=dispatch&team=t1"],
      ["内容运营团队seedsea · 已发布 v1", "/projects/p2/smart-teams?view=dispatch&team=t2"],
    ]);
  });

  it("未发布的团队不提供派发链接，而是引导去发布", () => {
    render(<DispatchDock teams={[{ id: "t3", name: "草稿团队", projectId: "p3", projectName: "x", publishedVersion: 0 }]} />);
    fireEvent.click(screen.getByRole("button", { name: /派发/ }));
    const nav = screen.getByRole("navigation", { name: "派发选择团队" });
    const link = nav.querySelector("a");
    expect(link?.textContent).toContain("未发布");
    expect(link?.getAttribute("href")).toBe("/projects/p3/smart-teams?view=designer&team=t3");
    expect(screen.getByText(/需要先在团队设计器里发布版本/)).not.toBeNull();
    // 不能出现派发链接，避免点了才发现派不了
    expect(nav.querySelector('a[href*="view=dispatch"]')).toBeNull();
  });

  it("没有可派发团队时说明原因并给出去向", () => {
    render(<DispatchDock teams={[]} />);
    fireEvent.click(screen.getByRole("button", { name: /派发/ }));
    expect(screen.getByText(/还没有团队/)).not.toBeNull();
    expect(screen.getByRole("link", { name: /团队/ }).getAttribute("href")).toBe("/team");
  });

  it("收起时可直接拖动圆形入口，拖动后不会误触打开", () => {
    render(<DispatchDock teams={teams} />);
    const orb = screen.getByRole("button", { name: /派发/ });
    fireEvent.mouseDown(orb, { clientX: 100, clientY: 100 });
    fireEvent.mouseMove(window, { clientX: 60, clientY: 80 });
    fireEvent.mouseUp(window);
    expect(orb.getAttribute("style")).toContain("transform");
    expect(screen.queryByRole("region", { name: "派发悬浮窗" })).toBeNull();
    fireEvent.click(orb);
    fireEvent.click(orb);
    expect(screen.getByRole("region", { name: "派发悬浮窗" })).not.toBeNull();
  });

  it("打开后仍可从标题栏拖动面板", () => {
    render(<DispatchDock teams={teams} />);
    fireEvent.click(screen.getByRole("button", { name: /派发/ }));
    const dock = screen.getByRole("region", { name: "派发悬浮窗" });
    const handle = screen.getByRole("button", { name: "拖动窗口" });
    fireEvent.mouseDown(handle, { clientX: 100, clientY: 100 });
    fireEvent.mouseMove(window, { clientX: 60, clientY: 80 });
    fireEvent.mouseUp(window);
    expect(dock.getAttribute("style")).toContain("transform");
  });

  it("可以关闭悬浮窗，关闭后不再渲染面板", () => {
    render(<DispatchDock teams={teams} />);
    fireEvent.click(screen.getByRole("button", { name: /派发/ }));
    fireEvent.click(screen.getByRole("button", { name: "收起派发悬浮窗" }));
    expect(screen.queryByRole("navigation", { name: "派发选择团队" })).toBeNull();
  });
});
