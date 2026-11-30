// @vitest-environment jsdom

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TaskLoopTab } from "./task-loop-tab";

const interactionId = "c".repeat(32);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function stubLoopFetch(loopRunId: string) {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/interactions")) {
      return Response.json({ interactions: [], capabilities: {} });
    }
    return Response.json({
      result: {
        run: { id: loopRunId, status: "waiting", statusReason: null, projectionVersion: 1 },
        nodes: [],
        activities: [],
        edges: [],
      },
    });
  }));
}

function renderTab(loopRun: { id: string; status: string; statusReason: string }) {
  stubLoopFetch(loopRun.id);
  render(<TaskLoopTab
    taskId="task_1"
    version={3}
    canDispatch={false}
    agentProfiles={[]}
    agentRun={null}
    loopRun={{
      id: loopRun.id,
      status: loopRun.status,
      statusReason: loopRun.statusReason,
      currentIteration: 1,
      stopReason: null,
      version: 4,
    }}
    onVersionChange={vi.fn()}
  />);
}

describe("TaskLoopTab page interaction entry", () => {
  it("shows the Worker page link while the Loop waits for a page submission", async () => {
    renderTab({
      id: "loop_run_1",
      status: "waiting",
      statusReason: `tui_page_interaction:${interactionId}`,
    });

    // 任务页此前完全没有入口，用户只能在运行页或终端里看到这条等待。
    await waitFor(() => expect(screen.getByLabelText("页面交互等待")).toBeTruthy());
    expect(screen.getByText("等待项目成员提交页面")).toBeTruthy();
    const link = screen.getByRole("link", { name: /打开页面/u });
    expect(link.getAttribute("href")).toBe(`/loop-interactions/${interactionId}`);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noreferrer");
  });

  it("does not show the page entry for an intervention wait", async () => {
    renderTab({
      id: "loop_run_2",
      status: "waiting",
      statusReason: "runtime_intervention:interaction_1",
    });

    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(screen.queryByLabelText("页面交互等待")).toBeNull();
    expect(screen.queryByRole("link", { name: /打开页面/u })).toBeNull();
  });
});
