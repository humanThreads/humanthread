import assert from "node:assert/strict";
import test from "node:test";

import {
  alignJtChapterWorkerStages,
  resolveJtChapterBindingTarget,
} from "./activate-jt-chapter-loop-binding.mjs";

function version(overrides = {}) {
  return {
    id: "loop_version_latest",
    versionNumber: 6,
    status: "published",
    graph: {
      nodes: [
        { key: "start", type: "start" },
        {
          key: "agent-action-3",
          type: "platform_action",
          executionTarget: "worker",
          action: "worker.git.sync",
        },
      ],
    },
    ...overrides,
  };
}

test("selects the chapter Loop latest published version after migration", () => {
  assert.deepEqual(resolveJtChapterBindingTarget(version()), version());
});

test("accepts an explicit target only when it is a published platform-sync version", () => {
  const target = version({ id: "loop_version_explicit", versionNumber: 7 });
  assert.deepEqual(resolveJtChapterBindingTarget(target, target.id), target);
});

test("rejects a version that still starts with the cached-rules Agent", () => {
  assert.throws(() => resolveJtChapterBindingTarget(version({
    graph: {
      nodes: [
        { key: "start", type: "start" },
        { key: "agent-action-3", type: "agent_action" },
      ],
    },
  })), /platform Git sync node/u);
});

test("rejects a requested version that differs from the latest published version", () => {
  assert.throws(
    () => resolveJtChapterBindingTarget(version(), "loop_version_old"),
    /latest published version/u,
  );
});

test("drops stage configuration only for nodes the migration turns into platform actions", () => {
  assert.deepEqual(alignJtChapterWorkerStages({
    "agent-action-3": { provider: "codex" },
    "agent-action-4": { provider: "codex" },
  }, {
    nodes: [
      { key: "agent-action-3", type: "platform_action" },
      { key: "agent-action-4", type: "agent_action" },
    ],
  }), {
    "agent-action-4": { provider: "codex" },
  });
});

test("rejects the legacy platform-owned Git sync version", () => {
  const target = version();
  target.graph.nodes[1].executionTarget = "platform";
  assert.throws(() => resolveJtChapterBindingTarget(target), /platform Git sync node/u);
});
