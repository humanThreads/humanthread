import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LoopRunRow } from "./loop-run-row";
import type { LoopRunListItem } from "../../lib/orchestration/loop-run-list";

function item(overrides: Partial<LoopRunListItem> = {}): LoopRunListItem {
  return {
    id: "loop_run:abc",
    status: "waiting",
    statusLabel: "等待中",
    statusTone: "dashboard-status--amber",
    definitionName: "TUI 页面交互冒烟",
    definitionVersion: "v1",
    taskTitle: null,
    taskShortId: null,
    projectName: "humanthread",
    targetLabel: "Linux Worker Pool",
    targetDetail: null,
    triggerLabel: "项目绑定",
    startedAt: new Date("2026-10-14T10:32:11.000Z"),
    finishedAt: null,
    createdAt: new Date("2026-10-14T10:32:11.000Z"),
    durationMs: null,
    waitingInteractionId: null,
    waitingIntervention: false,
    taskId: null,
    ...overrides,
  };
}

describe("Loop run row", () => {
  it("links straight to the waiting page interaction", () => {
    const interactionId = "b".repeat(32);
    const markup = renderToStaticMarkup(<LoopRunRow run={item({ waitingInteractionId: interactionId })} />);

    expect(markup).toContain(`/loop-interactions/${interactionId}`);
    expect(markup).toContain("打开页面");
    expect(markup).toContain("等待页面提交");
    expect(markup).toContain("/loop-runs/loop_run%3Aabc");
  });

  it("keeps other waiting reasons free of a page link", () => {
    const markup = renderToStaticMarkup(<LoopRunRow run={item()} />);

    expect(markup).not.toContain("/loop-interactions/");
    expect(markup).not.toContain("打开页面");
  });

  it("points a run waiting on a human intervention at the task Loop tab", () => {
    const markup = renderToStaticMarkup(<LoopRunRow run={item({
      waitingIntervention: true,
      taskId: "task:space:company:1:jt-1",
    })} />);

    expect(markup).toContain("等待人工介入");
    expect(markup).toContain("/tasks/task%3Aspace%3Acompany%3A1%3Ajt-1?section=Loop");
    expect(markup).toContain("去任务页处理");
    expect(markup).not.toContain("/loop-interactions/");
  });

  it("does not link an intervention the row has no task for", () => {
    const markup = renderToStaticMarkup(<LoopRunRow run={item({ waitingIntervention: true, taskId: null })} />);

    expect(markup).toContain("等待人工介入");
    expect(markup).not.toContain("/tasks/");
  });
});
