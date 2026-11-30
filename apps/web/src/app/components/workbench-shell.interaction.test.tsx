// @vitest-environment jsdom

import type { ComponentProps } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkbenchAppShell } from "./workbench-shell";
import { WORKBENCH_NAV_ITEMS } from "./workbench-nav";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  usePathname: () => "/tasks",
}));

vi.mock("next/link", async (importOriginal) => {
  const { default: Link } = await importOriginal<typeof import("next/link")>();
  return { default: (props: ComponentProps<typeof Link>) => <Link {...props} data-prefetch={String(props.prefetch)} /> };
});

afterEach(cleanup);

function renderShell() {
  render(
    <WorkbenchAppShell
      activeKey="tasks"
      title="任务中心"
      subtitle="当前线程"
      loginEmail="review@humanthread.cn"
    />,
  );
}

describe("工作台菜单意图预取接入", () => {
  it("桌面 rail 仅意图目标启用 full，当前页保持关闭", async () => {
    const user = userEvent.setup();
    renderShell();
    const rail = screen.getByRole("complementary", { name: "工作台导航" });
    const links = within(rail).getAllByRole("link");
    expect(links).toHaveLength(WORKBENCH_NAV_ITEMS.length);
    for (const link of links) expect(link.getAttribute("data-prefetch")).toBe("false");
    const project = links.find((link) => link.getAttribute("href") === "/projects")!;
    await user.hover(project);
    expect(project.getAttribute("data-prefetch")).toBe("true");
    const active = links.find((link) => link.getAttribute("aria-current") === "page")!;
    fireEvent.focus(active);
    fireEvent.touchStart(active);
    expect(active.getAttribute("data-prefetch")).toBe("false");
    expect(links.filter((link) => link.getAttribute("data-prefetch") === "true")).toHaveLength(1);
  });

  it("移动 drawer 打开不预取，focus/touch 启用目标，保留点击关闭", async () => {
    const user = userEvent.setup();
    renderShell();
    const trigger = screen.getByRole("button", { name: "打开工作台导航，当前栏目为任务中心" });
    await user.click(trigger);
    const dialog = screen.getByRole("dialog");
    const navigation = within(dialog).getByRole("navigation", { name: "移动端工作台导航" });
    for (const item of WORKBENCH_NAV_ITEMS) {
      expect(within(navigation).getByRole("link", { name: item.label }).getAttribute("data-prefetch")).toBe("false");
    }
    const project = within(navigation).getByRole("link", { name: "项目空间" });
    fireEvent.focus(project);
    expect(project.getAttribute("data-prefetch")).toBe("true");
    const active = within(navigation).getByRole("link", { name: "任务中心" });
    fireEvent.touchStart(active);
    expect(active.getAttribute("data-prefetch")).toBe("false");
    const another = WORKBENCH_NAV_ITEMS.find((item) => item.href !== "/projects" && item.key !== "tasks")!;
    const touchLink = within(navigation).getByRole("link", { name: another.label });
    fireEvent.touchStart(touchLink);
    expect(touchLink.getAttribute("data-prefetch")).toBe("true");
    project.addEventListener("click", (event) => event.preventDefault(), { once: true });
    await user.click(project);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});

describe("workbench shell mobile navigation", () => {
  it("keeps the full navigation behind a compact current-section trigger", async () => {
    const user = userEvent.setup();
    renderShell();

    expect(screen.queryByRole("dialog")).toBeNull();

    const trigger = screen.getByRole("button", {
      name: "打开工作台导航，当前栏目为任务中心",
    });
    await user.click(trigger);

    const dialog = screen.getByRole("dialog", { name: "工作台导航" });
    const navigation = within(dialog).getByRole("navigation", {
      name: "移动端工作台导航",
    });

    for (const item of WORKBENCH_NAV_ITEMS) {
      expect(within(navigation).getByRole("link", { name: item.label })).toBeTruthy();
    }
    expect(
      within(navigation).getByRole("link", { name: "任务中心" }).getAttribute("aria-current"),
    ).toBe("page");
  });

  it("portals the open navigation drawer outside the workbench header stacking context", async () => {
    const user = userEvent.setup();
    renderShell();

    await user.click(screen.getByRole("button", {
      name: "打开工作台导航，当前栏目为任务中心",
    }));

    const dialog = screen.getByRole("dialog", { name: "工作台导航" });
    expect(dialog.closest(".ht-dashboard")).toBeNull();
    expect(dialog.parentElement?.className).toBe("dashboard-mobile-layer");
    expect(dialog.parentElement?.parentElement).toBe(document.body);
  });

  it("closes the drawer and restores focus to the mobile navigation trigger", async () => {
    const user = userEvent.setup();
    renderShell();

    const trigger = screen.getByRole("button", {
      name: "打开工作台导航，当前栏目为任务中心",
    });
    await user.click(trigger);
    await user.click(screen.getByRole("button", { name: "关闭工作台导航" }));

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("closes the drawer after a navigation choice", async () => {
    const user = userEvent.setup();
    renderShell();

    await user.click(screen.getByRole("button", {
      name: "打开工作台导航，当前栏目为任务中心",
    }));
    const projectLink = screen.getByRole("link", { name: "项目空间" });
    projectLink.addEventListener("click", (event) => event.preventDefault(), { once: true });
    await user.click(projectLink);

    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("closes from the mobile backdrop and restores page scrolling", async () => {
    const user = userEvent.setup();
    renderShell();

    const trigger = screen.getByRole("button", {
      name: "打开工作台导航，当前栏目为任务中心",
    });
    await user.click(trigger);

    expect(screen.getByRole("dialog", { name: "工作台导航" })).toBeTruthy();
    expect(document.body.style.overflow).toBe("hidden");

    await user.click(screen.getByRole("button", { name: "关闭工作台导航遮罩" }));

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(document.body.style.overflow).toBe("");
  });
});
