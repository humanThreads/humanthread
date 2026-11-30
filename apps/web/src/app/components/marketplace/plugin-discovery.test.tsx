// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";

import type { MarketplacePluginView } from "../../../lib/marketplace/contracts";
import { PluginDiscovery } from "./plugin-discovery";

afterEach(cleanup);

const plugins: MarketplacePluginView[] = [
  { id: "a", name: "本地插件", version: "1.0.0", publisher: "local", license: "MIT", source: "local", compatibility: "M4", trust: "trusted", installed: true, updateAvailable: false },
  { id: "b", name: "在线插件", version: "2.0.0", publisher: "vendor", license: "Apache-2.0", source: "online", compatibility: "M4", trust: "revoked", installed: false, updateAvailable: true },
];

describe("PluginDiscovery", () => {
  it("marks offline/pending market and keeps local path available", () => {
    render(<PluginDiscovery backend="pending" plugins={[]} />);
    expect(screen.getByRole("status").textContent).toContain("市场关闭时仍可本地导入");
    expect(screen.getAllByText(/本地导入/u).length).toBeGreaterThan(0);
  });

  it("shows governance audit and revoke action only for site admins", () => {
    const { rerender } = render(<PluginDiscovery backend="connected" plugins={plugins} />);
    expect(screen.queryByRole("button", { name: "下架" })).toBeNull();
    rerender(<PluginDiscovery backend="connected" plugins={plugins} siteAdmin audit={[{ id: "a", pluginId: "b".repeat(32), action: "revoke", reason: "恶意插件", actorDigest: "c".repeat(32), createdAt: "2026-11-07T00:00:00.000Z" }]} />);
    expect(screen.getByRole("button", { name: "下架" })).toBeTruthy();
    expect(screen.getByText(/治理审计/u)).toBeTruthy();
    expect(screen.getByText(/恶意插件/u)).toBeTruthy();
  });

  it("does not claim backend pending when an empty connected catalog is returned", () => {
    render(<PluginDiscovery backend="connected" plugins={[]} />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText("没有可显示的插件")).toBeTruthy();
  });

  it("separates local and online sources and marks revoked plugins", async () => {
    render(<PluginDiscovery backend="connected" plugins={plugins} />);
    await userEvent.click(screen.getByRole("button", { name: /在线可获取/u }));
    expect(screen.getByText("在线插件")).toBeTruthy();
    expect(screen.queryByText("本地插件")).toBeNull();
    expect(screen.getAllByText(/已撤销/u).length).toBeGreaterThan(0);
  });

  it("summarises volumes and keeps the active source filter announced", () => {
    render(<PluginDiscovery backend="connected" plugins={plugins} />);
    expect(screen.getByText("共 2 个插件")).toBeTruthy();
    const all = screen.getByRole("button", { name: /全部/u });
    expect(all.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: /本地已安装/u }).getAttribute("aria-pressed")).toBe("false");
    // 每张卡片都要写明来源与安装状态，避免只靠颜色区分。
    expect(screen.getAllByText("在线").length).toBeGreaterThan(0);
    expect(screen.getAllByText("本地").length).toBeGreaterThan(0);
    expect(screen.getByText("已安装")).toBeTruthy();
  });

  it("keeps the card grid scannable with a single trust badge per plugin", () => {
    render(<PluginDiscovery backend="connected" plugins={plugins} />);
    expect(screen.getAllByText("可信")).toHaveLength(1);
    expect(screen.getAllByText("已撤销")).toHaveLength(1);
  });
});
