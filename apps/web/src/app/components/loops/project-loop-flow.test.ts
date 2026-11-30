import { describe, expect, it } from "vitest";
import { projectLoopGraphToGrantScope } from "./project-loop-flow";

describe("projectLoopGraphToGrantScope", () => {
  it("projects Worker-owned platform actions onto the local execution plane", () => {
    const scope = projectLoopGraphToGrantScope({
      schemaVersion: 1,
      inputSchema: { type: "object" },
      outputSchema: { type: "object" },
      limits: { maxStages: 4, maxRepeatCount: 1 },
      nodes: [
        { key: "start", label: "Start", type: "start" },
        { key: "sync", label: "同步 Worker Git 规则", type: "platform_action", executionTarget: "worker", action: "worker.git.sync" },
        { key: "end", label: "End", type: "end" },
      ],
      edges: [
        { id: "start-sync", source: "start", target: "sync", kind: "normal", outcome: "success" },
        { id: "sync-end", source: "sync", target: "end", kind: "normal", outcome: "success" },
      ],
    });

    expect(scope.executionPlanes).toEqual(["local"]);
    expect(scope.nodeKeys).toContain("sync");
  });
});
