import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { validateLoopGraph } from "../packages/orchestration-core/dist/index.js";
import {
  FIRST_AGENT_NODE_KEY,
  applyChapterLoopSyncMigration,
  migrateChapterLoopGraph,
  planChapterLoopSyncMigration,
} from "./migrate-jt-chapter-loop-platform-git-sync.mjs";

function graph(overrides = {}) {
  return {
    schemaVersion: 2,
    inputSchema: { type: "object" },
    outputSchema: { type: "object" },
    limits: { maxStages: 6, maxRepeatCount: 2 },
    nodes: [
      { key: "start", type: "start", label: "开始" },
      {
        key: "agent-action-3",
        type: "agent_action",
        label: "GIT CHECK",
        executionTarget: "local",
        promptTemplate: "Fetch the latest rules.",
      },
      {
        key: "PLAN_CHAPTER",
        type: "agent_action",
        label: "PLAN_CHAPTER",
        executionTarget: "local",
        promptTemplate: "Plan chapters.",
      },
      {
        key: "platform-action-5",
        type: "platform_action",
        label: "CONFIRM_CHAPTER",
        executionTarget: "platform",
        offlinePolicy: "online_required",
      },
      { key: "end", type: "end", label: "结束" },
    ],
    edges: [
      { id: "start-git", source: "start", target: "agent-action-3", kind: "normal", outcome: "success" },
      { id: "git-plan", source: "agent-action-3", target: "PLAN_CHAPTER", kind: "normal", outcome: "success" },
      { id: "plan-confirm", source: "PLAN_CHAPTER", target: "platform-action-5", kind: "normal", outcome: "success" },
      { id: "confirm-end", source: "platform-action-5", target: "end", kind: "normal", outcome: "success" },
    ],
    routingMetadata: {
      "agent-action-3": { responsibility: "Use the old cached rules." },
      PLAN_CHAPTER: { responsibility: "Plan chapters." },
      "platform-action-5": { responsibility: "Author confirms chapter scope and continuity." },
    },
    ...overrides,
  };
}

test("migrates the first post-start Agent into the platform Git sync action", () => {
  const source = graph();
  const migrated = migrateChapterLoopGraph(source);
  const node = migrated.nodes.find((candidate) => candidate.key === "agent-action-3");

  assert.deepEqual(node, {
    key: "agent-action-3",
    type: "platform_action",
    label: "同步 Worker Git 规则",
    executionTarget: "worker",
    action: "worker.git.sync",
  });
  assert.deepEqual(migrated.edges, source.edges);
  assert.match(migrated.routingMetadata["agent-action-3"].responsibility, /平台.*Agent/u);
  assert.equal(source.nodes[1].type, "agent_action");
  assert.deepEqual(validateLoopGraph(migrated), { ok: true, maxTransitions: 15 });
});

test("is idempotent after the platform sync node has been published", () => {
  const once = migrateChapterLoopGraph(graph());
  assert.deepEqual(migrateChapterLoopGraph(once), once);
});

test("repairs an existing platform-owned sync node in place without changing graph structure", () => {
  const source = graph({
    nodes: graph().nodes.map((node) => node.key === FIRST_AGENT_NODE_KEY
      ? { ...node, type: "platform_action", executionTarget: "platform", action: "worker.git.sync" }
      : node),
  });
  const migrated = migrateChapterLoopGraph(source);
  assert.equal(migrated.nodes.find((node) => node.key === FIRST_AGENT_NODE_KEY).executionTarget, "worker");
  assert.deepEqual(migrated.edges, source.edges);
  assert.deepEqual(migrateChapterLoopGraph(migrated), migrated);
});

test("rejects a graph where the target is not the immediate successor of start", () => {
  const source = graph({
    edges: graph().edges.filter((edge) => edge.id !== "start-git"),
  });

  assert.throws(() => migrateChapterLoopGraph(source), /agent-action-3.*start/u);
});

test("rejects an unsupported graph schema instead of silently dropping metadata", () => {
  assert.throws(
    () => migrateChapterLoopGraph({ ...graph(), schemaVersion: 3 }),
    /schemaVersion/u,
  );
});

test("repairs the existing CONFIRM_CHAPTER platform action as a human gate", () => {
  const migrated = migrateChapterLoopGraph(graph());
  const node = migrated.nodes.find((candidate) => candidate.key === "platform-action-5");

  assert.deepEqual(node, {
    key: "platform-action-5",
    type: "human_gate",
    label: "CONFIRM_CHAPTER",
    offlinePolicy: "online_required",
    executionTarget: "platform",
  });
  assert.match(
    migrated.routingMetadata["platform-action-5"].responsibility,
    /人工确认.*确认章节目标/u,
  );
  assert.deepEqual(migrated.edges, graph().edges);
  assert.deepEqual(validateLoopGraph(migrated), { ok: true, maxTransitions: 15 });
});

test("plans a new publication from the current immutable version", () => {
  const versionId = `loop_version_${createHash("sha256").update("loop_definition_chapter\0" + "6").digest("hex")}`;
  assert.deepEqual(planChapterLoopSyncMigration({
    definition: {
      id: "loop_definition_chapter",
      name: "章节生产",
      description: null,
      ownerUserId: "user_owner",
      draftRevision: 9,
      draftGraph: graph(),
      latestPublishedVersion: { id: "version_5", versionNumber: 5 },
    },
  }), {
    migrationRequired: true,
    graph: migrateChapterLoopGraph(graph()),
    nextVersionNumber: 6,
    versionId,
  });
  assert.equal(FIRST_AGENT_NODE_KEY, "agent-action-3");
});

test("does not publish a second migration after the graph is already migrated", () => {
  const migrated = migrateChapterLoopGraph(graph());
  const versionId = `loop_version_${createHash("sha256").update("loop_definition_chapter\0" + "7").digest("hex")}`;
  assert.deepEqual(planChapterLoopSyncMigration({
    definition: {
      id: "loop_definition_chapter",
      name: "章节生产",
      description: null,
      ownerUserId: "user_owner",
      draftRevision: 10,
      draftGraph: migrated,
      latestPublishedVersion: { id: "version_6", versionNumber: 6 },
    },
  }), {
    migrationRequired: false,
    graph: migrated,
    nextVersionNumber: 6,
    versionId,
  });
});

test("activates the revision produced by publishing the migrated version", async () => {
  const definition = {
    id: "loop_definition_chapter",
    name: "章节生产",
    description: null,
    ownerUserId: "user_owner",
    draftRevision: 9,
    draftGraph: graph(),
    latestPublishedVersion: { id: "version_5", versionNumber: 5 },
  };
  const migration = planChapterLoopSyncMigration({ definition });
  const calls = [];

  const result = await applyChapterLoopSyncMigration({
    definition,
    migration,
    saveLoopDraft: async (input) => {
      calls.push({ operation: "save", input });
      return { loopDefinitionId: definition.id, draftRevision: 10 };
    },
    publishLoopVersion: async (input) => {
      calls.push({ operation: "publish", input });
      return {
        loopDefinitionId: definition.id,
        versionId: migration.versionId,
        versionNumber: migration.nextVersionNumber,
        checksum: "checksum",
        maxTransitions: 15,
      };
    },
    activateLoopVersion: async (input) => {
      calls.push({ operation: "activate", input });
      return { loopDefinitionId: definition.id, activeVersionId: migration.versionId, draftRevision: 12 };
    },
  });

  assert.equal(calls[2].operation, "activate");
  assert.equal(calls[2].input.expectedDraftRevision, 11);
  assert.deepEqual(result.activated, {
    loopDefinitionId: definition.id,
    activeVersionId: migration.versionId,
    draftRevision: 12,
  });
});
