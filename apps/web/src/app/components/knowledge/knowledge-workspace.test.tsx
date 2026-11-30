// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KnowledgeWorkspace } from "./knowledge-workspace";

afterEach(cleanup);

function renderWorkspace() {
  return render(<KnowledgeWorkspace
    projectId="project_1"
    architectureViews={[{ id: "view_1", stableKey: "project.arch", title: "交付架构", latestVersion: 2, updatedAt: "2026-10-01" }]}
    progress={[{ id: "batch_1", status: "searchable", stage: "已入库", progress: 100, processedChunks: 3, totalChunks: 3, failureMessage: null }]}
    reviewPanel={<p>审核面板内容</p>}
    api={{ search: vi.fn().mockResolvedValue([]) }}
  />);
}

describe("KnowledgeWorkspace", () => {
  it("renders one horizontal tab per knowledge view with a single active tab", () => {
    renderWorkspace();

    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((tab) => tab.textContent)).toEqual(["查询", "进度", "审核", "架构"]);
    expect(tabs.map((tab) => tab.getAttribute("aria-selected"))).toEqual(["true", "false", "false", "false"]);
    expect(tabs.map((tab) => tab.getAttribute("tabindex"))).toEqual(["0", "-1", "-1", "-1"]);
    expect(screen.getByRole("tabpanel", { name: "查询" })).not.toBeNull();
  });

  it("switches the visible panel when a tab is clicked", () => {
    renderWorkspace();

    fireEvent.click(screen.getByRole("tab", { name: "进度" }));

    expect(screen.getByRole("tab", { name: "进度" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tabpanel", { name: "进度" })).not.toBeNull();
    expect(screen.queryByRole("tabpanel", { name: "查询" })).toBeNull();
    expect(screen.getByText("已处理 3 / 3 个分块")).not.toBeNull();
  });

  it("moves focus between tabs with the arrow keys", () => {
    renderWorkspace();

    const queryTab = screen.getByRole("tab", { name: "查询" });
    queryTab.focus();
    fireEvent.keyDown(queryTab, { key: "ArrowRight" });

    expect(screen.getByRole("tab", { name: "进度" }).getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: "进度" }));

    fireEvent.keyDown(screen.getByRole("tab", { name: "进度" }), { key: "End" });
    expect(screen.getByRole("tab", { name: "架构" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("交付架构")).not.toBeNull();
  });
});
