// @vitest-environment jsdom

import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DownloadCatalog } from "./download-catalog";

const macosEntry = {
  version: "1.4.0",
  objectKey: "downloads/desktop/macos/arm64/1.4.0/HumanThread.zip",
  fileName: "HumanThread-1.4.0-macos-arm64.zip",
  size: 12_345_678,
  sha256: "a".repeat(64),
  publishedAt: "2026-08-09T12:00:00.000Z",
};

afterEach(cleanup);

describe("DownloadCatalog", () => {
  it("renders real links only for published artifacts", () => {
    render(<DownloadCatalog catalog={{
      schemaVersion: 1,
      publishedAt: macosEntry.publishedAt,
      artifacts: { "desktop.macos.arm64": macosEntry },
    }} />);
    expect(screen.getByRole("link", { name: /下载 Apple Silicon/i }).getAttribute("href"))
      .toBe("/downloads/artifacts/desktop/macos/arm64");
    expect(screen.getAllByText("尚未发布").length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: /当前不可下载/ })).toBeNull();
    expect(screen.getAllByText("移动端").length).toBeGreaterThan(0);
    expect(screen.getByText("Android APK")).toBeTruthy();
    expect(screen.getByText("Agent CLI")).toBeTruthy();
  });

  it("按分类导航组织下载入口，并复用全局按钮配方", () => {
    render(<DownloadCatalog catalog={{
      schemaVersion: 1,
      publishedAt: macosEntry.publishedAt,
      artifacts: { "desktop.macos.arm64": macosEntry },
    }} />);

    const categoryNav = screen.getByRole("navigation", { name: "下载分类" });
    const desktopLink = within(categoryNav).getByRole("link", { name: /桌面客户端/ });
    const mobileLink = within(categoryNav).getByRole("link", { name: /移动端/ });
    const cliLink = within(categoryNav).getByRole("link", { name: /命令行/ });
    expect(desktopLink.getAttribute("href")).toBe("#downloads-desktop");
    expect(mobileLink.getAttribute("href")).toBe("#downloads-mobile");
    expect(cliLink.getAttribute("href")).toBe("#downloads-cli");
    expect(within(desktopLink).getByText("1/3")).toBeTruthy();
    expect(within(mobileLink).getByText("0/1")).toBeTruthy();
    expect(within(cliLink).getByText("0/1")).toBeTruthy();

    // Every category section keeps a stable anchor so the navigation lands.
    expect(document.getElementById("downloads-desktop")).toBeTruthy();
    expect(document.getElementById("downloads-mobile")).toBeTruthy();
    expect(document.getElementById("downloads-cli")).toBeTruthy();

    // Actions use the reviewed workbench button recipe instead of a local blue
    // one-off, so the page matches every other menu.
    const download = screen.getByRole("link", { name: /下载 Apple Silicon/i });
    expect(download.className).toContain("dashboard-primary-button");
    expect(download.className).not.toContain("bg-[#0969da]");
    const copy = screen.getByRole("button", { name: "复制 Apple Silicon SHA256" });
    expect(copy.className).toContain("dashboard-icon-button");
    expect(copy.textContent?.trim()).toBe("");
  });

  it("只提供 Apple Silicon，不再列 Intel 构建", () => {
    render(<DownloadCatalog catalog={{
      schemaVersion: 1,
      publishedAt: macosEntry.publishedAt,
      artifacts: { "desktop.macos.arm64": macosEntry },
    }} />);

    const canvas = screen.getByRole("tabpanel", { name: "macOS" });
    expect(within(canvas).getByText("Apple Silicon")).toBeTruthy();
    expect(within(canvas).queryByText("Intel")).toBeNull();
    expect(within(canvas).queryByText(/x64/)).toBeNull();
  });

  it("分类标题的图标独立于标题文本，不塞进 strong 里", () => {
    render(<DownloadCatalog catalog={{
      schemaVersion: 1,
      publishedAt: macosEntry.publishedAt,
      artifacts: { "desktop.macos.arm64": macosEntry },
    }} />);

    const heading = document.getElementById("downloads-desktop-title");
    expect(heading?.tagName).toBe("STRONG");
    expect(heading?.textContent?.trim()).toBe("桌面客户端");
    expect(heading?.querySelector("svg")).toBeNull();
    // 图标仍留在标题行内，只是作为独立的装饰元素。
    expect(heading?.parentElement?.querySelector("svg")).toBeTruthy();
  });

  it("把未发布产物显示为状态胶囊而不是失效按钮", () => {
    render(<DownloadCatalog catalog={{
      schemaVersion: 1,
      publishedAt: null,
      artifacts: {},
    }} />);

    expect(screen.queryAllByRole("link", { name: /^下载 / })).toHaveLength(0);
    // Only the active Desktop platform renders, so macOS (1) + mobile + CLI.
    expect(screen.getAllByText("尚未发布").length).toBe(3);
    // 未发布的产物只说状态，不再写「等待构建机发布」这类过程文案。
    expect(screen.queryByText(/等待构建机发布/)).toBeNull();
  });

  it("switches Desktop platforms through accessible tabs", async () => {
    render(<DownloadCatalog catalog={{
      schemaVersion: 1,
      publishedAt: macosEntry.publishedAt,
      artifacts: { "desktop.macos.arm64": macosEntry },
    }} />);

    const macosTab = screen.getByRole("tab", { name: "macOS" });
    const windowsTab = screen.getByRole("tab", { name: "Windows" });
    expect(macosTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tabpanel", { name: "macOS" })).toBeTruthy();
    expect(screen.getByRole("link", { name: /下载 Apple Silicon/i })).toBeTruthy();

    await userEvent.click(windowsTab);
    expect(windowsTab.getAttribute("aria-selected")).toBe("true");
    const windowsPanel = screen.getByRole("tabpanel", { name: "Windows" });
    expect(windowsPanel).toBeTruthy();
    expect(screen.queryByRole("link", { name: /下载 Apple Silicon/i })).toBeNull();
    expect(within(windowsPanel).getByText("尚未发布")).toBeTruthy();

    await userEvent.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: "Linux" }).getAttribute("aria-selected")).toBe("true");
    await userEvent.keyboard("{Home}");
    expect(macosTab.getAttribute("aria-selected")).toBe("true");
  });

  it("shows release metadata and copies SHA256", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    render(<DownloadCatalog catalog={{
      schemaVersion: 1,
      publishedAt: macosEntry.publishedAt,
      artifacts: { "desktop.macos.arm64": macosEntry },
    }} />);
    expect(screen.getByText(/版本 1\.4\.0/)).toBeTruthy();
    expect(screen.getByText(/11\.8 MB/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "复制 Apple Silicon SHA256" }));
    expect(writeText).toHaveBeenCalledWith(macosEntry.sha256);
    // Feedback lives on the control itself so the row keeps a stable width.
    expect(screen.getByRole("button", { name: "已复制 Apple Silicon SHA256" })).toBeTruthy();
  });

  it("shows CLI prerequisites and both local install commands", () => {
    render(<DownloadCatalog catalog={{ schemaVersion: 1, publishedAt: null, artifacts: {} }} />);
    expect(screen.getByText(/Node.js 22\+/)).toBeTruthy();
    expect(screen.getAllByText(/npm install -g/)).toHaveLength(2);
    expect(screen.getByText("ht --help")).toBeTruthy();
  });
});
