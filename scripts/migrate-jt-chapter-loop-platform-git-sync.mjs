#!/usr/bin/env node
/**
 * One-off JT chapter-production migration. The custom Loop predates the
 * platform Git sync action and starts with a GIT CHECK Agent, so the stale
 * checkout rules decide whether new rules can ever be fetched. Replace that
 * first Agent in place with the platform action and keep every edge and node
 * key unchanged.
 *
 * Dry run (default): validates and prints the migration plan.
 * Apply: `--apply` publishes and activates a new immutable Loop version.
 */
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";

export const LOOP_DEFINITION_ID = "loop_definition_0b856c19e08b7d41617210b0cb94b9ca5fe6fdc33c4abcad5aaf89426f482c35";
export const FIRST_AGENT_NODE_KEY = "agent-action-3";
export const SYNC_NODE_LABEL = "同步 Worker Git 规则";
export const CHAPTER_CONFIRM_NODE_KEY = "platform-action-5";
export const CHAPTER_CONFIRM_PROMPT = "确认章节目标、场景安排、人物知识边界、技术表现、线索动作和资源变化";

export function migrateChapterLoopGraph(graph) {
  if (!graph || typeof graph !== "object" || Array.isArray(graph)) throw new Error("Chapter Loop graph is invalid");
  if (graph.schemaVersion !== 1 && graph.schemaVersion !== 2) throw new Error("Unsupported chapter Loop schemaVersion");
  if (!Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) throw new Error("Chapter Loop graph nodes or edges are invalid");
  const start = graph.nodes.find((node) => node?.type === "start");
  if (!start) throw new Error("Chapter Loop graph has no start node");
  const firstEdges = graph.edges.filter((edge) => edge?.source === start.key);
  if (firstEdges.length !== 1 || firstEdges[0]?.target !== FIRST_AGENT_NODE_KEY) {
    throw new Error(`${FIRST_AGENT_NODE_KEY} must be the immediate successor of start`);
  }
  const target = graph.nodes.find((node) => node?.key === FIRST_AGENT_NODE_KEY);
  if (!target) throw new Error(`Chapter Loop node ${FIRST_AGENT_NODE_KEY} is missing`);
  if (target.type === "platform_action" && target.action === "worker.git.sync") {
    if (target.executionTarget === "worker") return graph;
    const nodes = graph.nodes.map((node) => node.key === FIRST_AGENT_NODE_KEY
      ? { ...node, executionTarget: "worker" }
      : node);
    return { ...graph, nodes };
  }
  if (target.type !== "agent_action") {
    throw new Error(`Chapter Loop node ${FIRST_AGENT_NODE_KEY} must be the original Agent node`);
  }
  if (graph.nodes.some((node) => node?.type === "platform_action" && node.action === "worker.git.sync")) {
    throw new Error("Chapter Loop graph already has a different platform Git sync node");
  }

  const nodes = graph.nodes.map((node) => {
    if (node.key === FIRST_AGENT_NODE_KEY) {
      return {
        key: node.key,
        ...(node.nodeId ? { nodeId: node.nodeId } : {}),
        type: "platform_action",
        label: SYNC_NODE_LABEL,
        executionTarget: "worker",
        action: "worker.git.sync",
      };
    }
    if (node.key === CHAPTER_CONFIRM_NODE_KEY) {
      if (node.type === "human_gate") return node;
      if (node.type !== "platform_action" || node.action) {
        throw new Error(`Chapter Loop node ${CHAPTER_CONFIRM_NODE_KEY} must be the original CONFIRM_CHAPTER platform action`);
      }
      return {
        key: node.key,
        ...(node.nodeId ? { nodeId: node.nodeId } : {}),
        type: "human_gate",
        label: node.label,
        ...(node.offlinePolicy ? { offlinePolicy: node.offlinePolicy } : {}),
        executionTarget: "platform",
        ...(graph.schemaVersion === 1 ? { prompt: CHAPTER_CONFIRM_PROMPT } : {}),
      };
    }
    return node;
  });
  if (graph.schemaVersion !== 2) return { ...graph, nodes };

  const targetNode = nodes.find((node) => node.key === FIRST_AGENT_NODE_KEY);
  const metadataKey = targetNode?.nodeId ?? FIRST_AGENT_NODE_KEY;
  const confirmNode = nodes.find((node) => node.key === CHAPTER_CONFIRM_NODE_KEY);
  const confirmMetadataKey = confirmNode?.nodeId ?? CHAPTER_CONFIRM_NODE_KEY;
  const existingConfirmMetadata = graph.routingMetadata?.[confirmMetadataKey]
    ?? graph.routingMetadata?.[CHAPTER_CONFIRM_NODE_KEY]
    ?? {};
  return {
    ...graph,
    nodes,
    routingMetadata: {
      ...graph.routingMetadata,
      [metadataKey]: {
        responsibility: "平台在首个 Agent 启动前强制拉取规则源分支，并将当前规则文件同步到任务工作树；本地旧规则不能决定是否更新。",
      },
      [confirmMetadataKey]: {
        ...existingConfirmMetadata,
        responsibility: `${existingConfirmMetadata.responsibility ?? ""}。通过「人工确认」审批口令：「${CHAPTER_CONFIRM_PROMPT}」`.replace(/^。/u, "").slice(0, 4_000),
      },
    },
  };
}

export function planChapterLoopSyncMigration(input) {
  const graph = migrateChapterLoopGraph(input.definition.draftGraph);
  const latestVersionNumber = input.definition.latestPublishedVersion?.versionNumber ?? 0;
  const digest = createHash("sha256")
    .update(input.definition.id)
    .update("\0")
    .update(String(Math.max(latestVersionNumber, 1) + 1))
    .digest("hex");
  return {
    migrationRequired: graph !== input.definition.draftGraph,
    graph,
    nextVersionNumber: graph === input.definition.draftGraph ? latestVersionNumber : latestVersionNumber + 1,
    versionId: `loop_version_${digest}`,
  };
}

export async function applyChapterLoopSyncMigration({
  definition,
  migration,
  saveLoopDraft,
  publishLoopVersion,
  activateLoopVersion,
}) {
  const saved = await saveLoopDraft({
    command: command(definition, "draft"),
    loopDefinitionId: definition.id,
    name: definition.name,
    description: definition.description,
    graph: migration.graph,
    expectedDraftRevision: definition.draftRevision,
  });
  const published = await publishLoopVersion({
    command: command(definition, "publish"),
    loopDefinitionId: definition.id,
    versionId: migration.versionId,
    nextVersion: migration.nextVersionNumber,
    expectedDraftRevision: saved.draftRevision,
    graph: migration.graph,
  });
  const activated = await activateLoopVersion({
    command: command(definition, "activate"),
    loopDefinitionId: definition.id,
    activeVersionId: published.versionId,
    // Publishing advances the Definition revision once more than the draft save.
    expectedDraftRevision: saved.draftRevision + 1,
  });
  return { saved, published, activated };
}

function commandId(definition, phase) {
  return `repair:jt-chapter-platform-git-sync:${definition.draftRevision}:${phase}`;
}

function command(definition, phase) {
  return {
    commandId: commandId(definition, phase),
    correlationId: "repair:jt-chapter-platform-git-sync",
    actor: { type: "user", id: definition.ownerUserId },
    payload: { operation: "migrate_jt_chapter_platform_git_sync" },
    issuedAt: new Date(),
  };
}

export async function main() {
  const apply = process.argv.includes("--apply") || process.env.HT_REPAIR_APPLY === "1";
  const { prisma, saveLoopDraft, publishLoopVersion, activateLoopVersion } = await import("/app/packages/db/dist/index.js");
  const { validateLoopGraph } = await import("/app/packages/orchestration-core/dist/index.js");
  try {
    const definition = await prisma.loopDefinition.findUnique({
      where: { id: LOOP_DEFINITION_ID },
      select: {
        id: true,
        name: true,
        description: true,
        ownerUserId: true,
        draftRevision: true,
        draftGraph: true,
        status: true,
        latestPublishedVersion: { select: { id: true, versionNumber: true } },
      },
    });
    if (!definition) throw new Error("Chapter Loop definition not found");
    const migration = planChapterLoopSyncMigration({ definition });
    const migrated = migration.graph;
    const validation = validateLoopGraph(migrated);
    const plan = {
      mode: apply ? "apply" : "dry-run",
      loopDefinitionId: definition.id,
      name: definition.name,
      draftRevision: definition.draftRevision,
      latestPublishedVersion: definition.latestPublishedVersion,
      migrationRequired: migration.migrationRequired,
      nextVersionNumber: migration.nextVersionNumber,
      nextVersionId: migration.versionId,
      firstNode: migrated.nodes.find((node) => node.key === FIRST_AGENT_NODE_KEY),
      edgesUnchanged: JSON.stringify(migrated.edges) === JSON.stringify(definition.draftGraph?.edges),
      validation,
    };
    console.log(JSON.stringify(plan, null, 2));
    if (!validation.ok) {
      process.exitCode = 1;
      return;
    }
    if (!migration.migrationRequired) {
      console.log(JSON.stringify({ phase: "already-migrated", applied: false }));
      return;
    }
    if (!apply) return;

    const { saved, published, activated } = await applyChapterLoopSyncMigration({
      definition,
      migration,
      saveLoopDraft,
      publishLoopVersion,
      activateLoopVersion,
    });
    console.log(JSON.stringify({ phase: "applied", saved, published, activated }, null, 2));
  } finally {
    await prisma.$disconnect();
  }
}

if (process.env.HT_REPAIR_RUN === "1" || (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)) {
  await main();
}
