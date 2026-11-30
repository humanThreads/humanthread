// @vitest-environment jsdom

import type { ComponentProps } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkbenchNavigationLink } from "./workbench-navigation-link";

// Observe prefetch while retaining the real Next Link DOM and event behavior.
vi.mock("next/link", async (importOriginal) => {
  const { default: Link } = await importOriginal<typeof import("next/link")>();
  return { default: (props: ComponentProps<typeof Link>) => <Link {...props} data-prefetch={String(props.prefetch)} /> };
});

afterEach(cleanup);

describe("工作台导航意图预取", () => {
  it("无用户意图时关闭预取", () => {
    render(<WorkbenchNavigationLink href="/projects">项目空间</WorkbenchNavigationLink>);
    expect(screen.getByRole("link").getAttribute("data-prefetch")).toBe("false");
  });

  it.each(["hover", "focus", "touch"] as const)("%s 后启用完整预取", async (intent) => {
    const user = userEvent.setup();
    render(<WorkbenchNavigationLink href="/projects">项目空间</WorkbenchNavigationLink>);
    const link = screen.getByRole("link");
    if (intent === "hover") await user.hover(link);
    if (intent === "focus") await user.tab();
    if (intent === "touch") fireEvent.touchStart(link);
    expect(link.getAttribute("data-prefetch")).toBe("true");
  });

  it("当前页始终不预取且保留 ARIA", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<WorkbenchNavigationLink href="/tasks" active aria-current="page" className="is-active">任务中心</WorkbenchNavigationLink>);
    const link = screen.getByRole("link");
    await user.hover(link);
    await user.tab();
    fireEvent.touchStart(link);
    expect(link.getAttribute("data-prefetch")).toBe("false");
    expect(link.getAttribute("aria-current")).toBe("page");
    expect(link.className).toBe("is-active");
    rerender(<WorkbenchNavigationLink href="/tasks">任务中心</WorkbenchNavigationLink>);
    expect(link.getAttribute("data-prefetch")).toBe("false");
  });

  it("已启用的链接变为当前页后关闭预取", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<WorkbenchNavigationLink href="/tasks">任务中心</WorkbenchNavigationLink>);
    await user.hover(screen.getByRole("link"));
    rerender(<WorkbenchNavigationLink href="/tasks" active>任务中心</WorkbenchNavigationLink>);
    expect(screen.getByRole("link").getAttribute("data-prefetch")).toBe("false");
  });

  it("保留原 Link 对象 href、点击和修饰键行为", () => {
    const onClick = vi.fn();
    render(<WorkbenchNavigationLink href={{ pathname: "/projects", query: { space: "a" } }} onClick={onClick} replace scroll={false}>项目空间</WorkbenchNavigationLink>);
    const link = screen.getByRole("link");
    expect(link.getAttribute("href")).toBe("/projects?space=a");
    const event = new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true });
    fireEvent(link, event);
    expect(onClick).toHaveBeenCalledOnce();
    expect(event.defaultPrevented).toBe(false);
  });

  it("保留外链 target/rel 与原意图回调", async () => {
    const user = userEvent.setup();
    const onMouseEnter = vi.fn();
    const onFocus = vi.fn();
    const onTouchStart = vi.fn();
    render(<WorkbenchNavigationLink href="https://example.com" target="_blank" rel="noreferrer" onMouseEnter={onMouseEnter} onFocus={onFocus} onTouchStart={onTouchStart}>外链</WorkbenchNavigationLink>);
    const link = screen.getByRole("link");
    await user.hover(link);
    await user.tab();
    fireEvent.touchStart(link);
    expect(link.getAttribute("href")).toBe("https://example.com");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noreferrer");
    expect(onMouseEnter).toHaveBeenCalledOnce();
    expect(onFocus).toHaveBeenCalledOnce();
    expect(onTouchStart).toHaveBeenCalledOnce();
  });
});
