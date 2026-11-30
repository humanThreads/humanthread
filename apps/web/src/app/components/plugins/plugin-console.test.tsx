// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PluginConsole, type PluginInstallationView } from "./plugin-console";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const INSTALLATION: PluginInstallationView = {
  id: "a".repeat(32),
  packageId: "humanthread.sample",
  displayName: "示例插件",
  version: "1.0.0",
  digest: `sha256:${"b".repeat(64)}`,
  status: "enabled",
  revision: 3,
  grantedProjectCount: 2,
  updatedAt: "2026-11-07T00:00:00.000Z",
};

const CATALOG = [{
  id: "c".repeat(32),
  packageId: "humanthread.sample",
  version: "1.1.0",
  displayName: "示例插件",
  digest: `sha256:${"d".repeat(64)}`,
}];

describe("PluginConsole", () => {
  it("renders installations and lifecycle actions for managers", () => {
    render(<PluginConsole companyId="company-a" canManage installations={[INSTALLATION]} catalog={CATALOG} />);
    expect(screen.getAllByText("示例插件").length).toBeGreaterThan(0);
    expect(screen.getByText("已启用")).toBeTruthy();
    expect(screen.getByRole("button", { name: "回滚" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "卸载" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "升级到 1.1.0" })).toBeTruthy();
  });

  it("hides management actions for read-only members", () => {
    render(<PluginConsole companyId="company-a" canManage={false} installations={[INSTALLATION]} catalog={CATALOG} />);
    expect(screen.getByText(/只读：需要 owner 或 admin/u)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "回滚" })).toBeNull();
    expect(screen.queryByRole("button", { name: "安装" })).toBeNull();
  });

  it("requires confirmation before installing", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ ok: true, result: INSTALLATION }));
    render(<PluginConsole companyId="company-a" canManage installations={[]} catalog={CATALOG} />);
    await userEvent.click(screen.getByRole("button", { name: "安装" }));
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("lays installations out as a labelled table with lifecycle status", () => {
    render(<PluginConsole companyId="company-a" canManage installations={[INSTALLATION]} catalog={CATALOG} />);
    expect(screen.getByRole("columnheader", { name: "插件" })).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: "操作" })).toBeTruthy();
    expect(screen.getByRole("row", { name: /示例插件/u })).toBeTruthy();
    expect(screen.getAllByText(/humanthread\.sample/u).length).toBeGreaterThan(0);
  });

  it("keeps the install catalog inline with the installation table", () => {
    render(<PluginConsole companyId="company-a" canManage installations={[INSTALLATION]} catalog={CATALOG} />);
    expect(screen.getByRole("heading", { name: "可安装版本" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "安装" })).toBeTruthy();
  });

  it("shows API failures instead of pretending success", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ ok: false, error: "签名不可信" }, { status: 400 }));
    render(<PluginConsole companyId="company-a" canManage installations={[INSTALLATION]} catalog={CATALOG} />);
    await userEvent.click(screen.getByRole("button", { name: "禁用" }));
    await userEvent.click(screen.getByRole("button", { name: "确认" }));
    expect((await screen.findByRole("alert")).textContent).toContain("签名不可信");
  });
});
