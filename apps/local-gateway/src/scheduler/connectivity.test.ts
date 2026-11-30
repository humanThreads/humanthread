import { describe, expect, it } from "vitest";

import { applyConnectivityChange } from "./connectivity";

const runningTask = {
  taskId: "task-1",
  haGroupId: "a".repeat(32),
  modelRouteRef: "route-1",
  state: "running" as const,
};

describe("gateway connectivity policy", () => {
  it("continues the local queue and flushes cached platform events once after recovery", () => {
    const offline = applyConnectivityChange({
      source: "platform",
      state: "offline",
      tasks: [runningTask],
      pendingEvents: ["event-1", "event-2"],
    });
    expect(offline).toMatchObject({ newDispatchAllowed: true, cachedEventCount: 2 });

    const recovered = applyConnectivityChange({
      source: "platform",
      state: "online",
      tasks: [runningTask],
      pendingEvents: offline.pendingEvents,
    });
    expect(recovered).toMatchObject({ newDispatchAllowed: true, flushEvents: ["event-1", "event-2"] });
  });

  it("stops new dispatch while its Worker is unreachable", () => {
    expect(applyConnectivityChange({
      source: "worker",
      state: "offline",
      tasks: [runningTask],
      pendingEvents: [],
    })).toMatchObject({
      newDispatchAllowed: false,
      tasks: [{ taskId: "task-1", state: "blocked", blockReason: "gateway_unreachable" }],
    });
  });

  it("blocks only affected tasks when their model routes are unavailable", () => {
    expect(applyConnectivityChange({
      source: "upstream",
      state: "offline",
      affectedRouteRefs: ["route-1"],
      tasks: [runningTask, { ...runningTask, taskId: "task-2", modelRouteRef: "route-2" }],
      pendingEvents: [],
    })).toMatchObject({
      newDispatchAllowed: true,
      tasks: [
        { taskId: "task-1", state: "blocked", blockReason: "upstream_unavailable" },
        { taskId: "task-2", state: "running" },
      ],
    });
  });
});
