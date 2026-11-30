import { describe, expect, it } from "vitest";

import { createIntentSync } from "./intent-sync";

describe("local gateway intent sync", () => {
  it("applies the same task intent idempotently and preserves local execution state", () => {
    const sync = createIntentSync();
    const intent = {
      taskId: "task-1",
      projectId: "project-1",
      projectSlug: "humanthread",
      loopRunId: "loop-run-1",
      haGroupId: "a".repeat(32),
      budgetVersion: 1,
      modelRouteRef: "route-1",
      modelPolicy: { provider: "fixture", model: "fixture", fallback: "compatible_channel_only" as const },
      workflowVersionRef: "workflow-1",
      pluginVersionRefs: [],
      credentialRequirements: [],
      taskShortId: "HT100001",
      priority: 10,
      idempotencyKey: "intent-1",
    };

    expect(sync.apply(intent)).toMatchObject({ taskId: "task-1", outcome: "queued" });
    expect(sync.transition("task-1", "running")).toMatchObject({ state: "running" });
    expect(sync.apply(intent)).toMatchObject({ taskId: "task-1", outcome: "unchanged", state: "running" });
    expect(sync.list()).toHaveLength(1);
  });
});
