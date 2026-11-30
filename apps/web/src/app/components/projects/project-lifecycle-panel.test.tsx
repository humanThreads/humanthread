// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

import { ProjectLifecyclePanel } from "./project-lifecycle-panel";

afterEach(() => {
  cleanup();
  refresh.mockReset();
});

describe("ProjectLifecyclePanel", () => {
  it("completes a project directly when every milestone is done", async () => {
    const change = vi.fn().mockResolvedValue({});
    render(<ProjectLifecyclePanel
      projectId="project_1"
      status="active"
      version={7}
      canManage
      openMilestoneCount={0}
      api={{ change }}
    />);

    fireEvent.click(screen.getByRole("button", { name: /完成项目/u }));
    fireEvent.click(await screen.findByRole("button", { name: "确认完成" }));

    await waitFor(() => expect(change).toHaveBeenCalledWith({
      command: "complete",
      expectedVersion: 7,
    }));
    expect(refresh).toHaveBeenCalled();
  });

  it("requires a written reason before forcing past open milestones", async () => {
    const change = vi.fn().mockResolvedValue({});
    render(<ProjectLifecyclePanel
      projectId="project_1"
      status="draft"
      version={41}
      canManage
      openMilestoneCount={3}
      api={{ change }}
    />);

    fireEvent.click(screen.getByRole("button", { name: /完成项目/u }));
    const confirm = await screen.findByRole("button", { name: "确认完成" });
    // The reason is the audit trail for closing with open work, so it must not
    // be possible to submit without it.
    expect(confirm.hasAttribute("disabled")).toBe(true);

    fireEvent.change(screen.getByLabelText("强制完成原因"), { target: { value: "剩余范围转入后续项目" } });
    fireEvent.click(confirm);

    await waitFor(() => expect(change).toHaveBeenCalledWith({
      command: "complete",
      expectedVersion: 41,
      force: true,
      reason: "剩余范围转入后续项目",
    }));
  });

  it("offers pause and resume so an administrator can change the status directly", async () => {
    const change = vi.fn().mockResolvedValue({});
    const { unmount } = render(<ProjectLifecyclePanel
      projectId="project_1"
      status="active"
      version={12}
      canManage
      openMilestoneCount={0}
      api={{ change }}
    />);

    fireEvent.click(screen.getByRole("button", { name: /暂停项目/u }));
    await waitFor(() => expect(change).toHaveBeenCalledWith({ command: "pause", expectedVersion: 12 }));
    unmount();
    change.mockClear();

    render(<ProjectLifecyclePanel
      projectId="project_1"
      status="paused"
      version={13}
      canManage
      openMilestoneCount={0}
      api={{ change }}
    />);
    fireEvent.click(screen.getByRole("button", { name: /恢复项目/u }));
    await waitFor(() => expect(change).toHaveBeenCalledWith({ command: "resume", expectedVersion: 13 }));
  });

  it("explains that a live Worker pool must stop before the project closes", async () => {
    const change = vi.fn().mockRejectedValue(Object.assign(
      new Error("该项目的 Worker 仍有 2 个存活实例，请先停掉后再完成或关闭项目"),
      { code: "worker_instances_alive" },
    ));
    render(<ProjectLifecyclePanel
      projectId="project_1"
      status="active"
      version={7}
      canManage
      openMilestoneCount={0}
      api={{ change }}
    />);

    fireEvent.click(screen.getByRole("button", { name: /完成项目/u }));
    fireEvent.click(await screen.findByRole("button", { name: "确认完成" }));

    // 面板与对话框都给出同一条原因，用户在两处都能看到阻塞理由。
    expect((await screen.findAllByText(/Worker 仍有 2 个存活实例/u)).length).toBeGreaterThan(0);
  });

  it("offers cancelling with an explicit confirmation", async () => {
    const change = vi.fn().mockResolvedValue({});
    render(<ProjectLifecyclePanel
      projectId="project_1"
      status="active"
      version={5}
      canManage
      openMilestoneCount={0}
      api={{ change }}
    />);

    fireEvent.click(screen.getByRole("button", { name: /取消项目/u }));
    fireEvent.click(await screen.findByRole("button", { name: "确认取消" }));

    await waitFor(() => expect(change).toHaveBeenCalledWith({ command: "cancel", expectedVersion: 5 }));
  });

  it("offers archiving only after the project reached a terminal state", () => {
    render(<ProjectLifecyclePanel
      projectId="project_1"
      status="completed"
      version={9}
      canManage
      openMilestoneCount={0}
      api={{ change: vi.fn() }}
    />);

    expect(screen.getByRole("button", { name: /归档项目/u })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /完成项目/u })).toBeNull();
  });

  it("hides lifecycle controls from members who cannot manage them", () => {
    render(<ProjectLifecyclePanel
      projectId="project_1"
      status="active"
      version={1}
      canManage={false}
      openMilestoneCount={0}
      api={{ change: vi.fn() }}
    />);

    expect(screen.queryByRole("button", { name: /完成项目/u })).toBeNull();
    expect(screen.queryByRole("button", { name: /归档项目/u })).toBeNull();
  });

  it("keeps a completed project from being completed twice", () => {
    render(<ProjectLifecyclePanel
      projectId="project_1"
      status="completed"
      version={9}
      canManage
      openMilestoneCount={0}
      api={{ change: vi.fn() }}
    />);

    expect(screen.queryByRole("button", { name: /完成项目/u })).toBeNull();
  });
});
