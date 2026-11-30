#!/usr/bin/env node
/**
 * One-off production repair: the `章节生产` Loop published a
 * `platform_action` node (CONFIRM_CHAPTER) without an action key, so the
 * platform could only fail the node after dispatch. Replace it with a
 * `human_gate` that keeps the existing success route, then publish and
 * activate the repaired version.
 *
 * Dry run (default): prints the planned change and validation result.
 * Apply: `--apply` performs save, publish and activate.
 */
import { pathToFileURL } from "node:url";

const LOOP_DEFINITION_ID = "loop_definition_0b856c19e08b7d41617210b0cb94b9ca5fe6fdc33c4abcad5aaf89426f482c35";
const CONFIRM_NODE_KEY = "platform-action-5";

export const HUMAN_GATE_PROMPT = "确认 JT100031 CH-019-CH-021 规划";

export function repairChapterLoopGraph(graph) {
  const nodes = graph.nodes.map((node) => (
    node.key === CONFIRM_NODE_KEY
      ? {
          key: node.key,
          type: "human_gate",
          label: node.label,
          offlinePolicy: node.offlinePolicy,
          executionTarget: "platform",
          ...(node.nodeId ? { nodeId: node.nodeId } : {}),
          // Schema v1 carries the gate prompt on the node; the v2 authoring
          // contract is strict and keeps it in routing responsibility instead.
          ...(graph.schemaVersion === 1 ? { prompt: HUMAN_GATE_PROMPT } : {}),
        }
      : node
  ));
  if (graph.schemaVersion !== 2 || !graph.routingMetadata) return { ...graph, nodes };
  const confirmNode = nodes.find((node) => node.key === CONFIRM_NODE_KEY);
  const nodeId = confirmNode?.nodeId ?? CONFIRM_NODE_KEY;
  const existing = graph.routingMetadata[nodeId] ?? graph.routingMetadata[CONFIRM_NODE_KEY];
  return {
    ...graph,
    nodes,
    routingMetadata: {
      ...graph.routingMetadata,
      [nodeId]: {
        ...existing,
        responsibility: `${existing?.responsibility ?? ""}。通过「人工确认」审批口令：「${HUMAN_GATE_PROMPT}」`.slice(0, 4_000),
      },
    },
  };
}

async function main() {
  const apply = process.argv.includes("--apply") || process.env.HT_REPAIR_APPLY === "1";
  const { prisma } = await import("/app/packages/db/dist/index.js");
  const { validateLoopGraph } = await import("/app/packages/orchestration-core/dist/index.js");
  try {
    const definition = await prisma.loopDefinition.findUnique({
      where: { id: LOOP_DEFINITION_ID },
      select: {
        id: true, name: true, description: true, spaceId: true, ownerUserId: true,
        scope: true, origin: true, draftRevision: true, draftGraph: true, status: true,
        latestPublishedVersion: { select: { id: true, versionNumber: true } },
      },
    });
    if (!definition) throw new Error("Loop definition not found");

    const repaired = repairChapterLoopGraph(definition.draftGraph);
    const validation = validateLoopGraph(repaired);
    console.log(JSON.stringify({
      phase: "validate",
      name: definition.name,
      status: definition.status,
      draftRevision: definition.draftRevision,
      latestPublishedVersion: definition.latestPublishedVersion,
      confirmNode: repaired.nodes.find((node) => node.key === CONFIRM_NODE_KEY),
      validation,
    }, null, 2));
    if (!validation.ok) {
      process.exitCode = 1;
      return;
    }
    if (!apply) {
      console.log(JSON.stringify({ phase: "dry-run", applied: false }));
      return;
    }

    const now = new Date();
    const commandId = `repair:jt-chapter-human-gate:${definition.draftRevision}`;
    const { saveLoopDraft, publishLoopVersion, activateLoopVersion } = await import("/app/packages/db/dist/index.js");
    const saved = await saveLoopDraft({
      command: {
        commandId: `${commandId}:draft`,
        correlationId: commandId,
        actor: { type: "user", id: definition.ownerUserId },
        payload: {},
        issuedAt: now,
      },
      loopDefinitionId: definition.id,
      name: definition.name,
      description: definition.description,
      graph: repaired,
      expectedDraftRevision: definition.draftRevision,
    });
    const versionId = `loop_version_${definition.id.replace(/^loop_definition_/, "").slice(0, 40)}_hg`;
    const published = await publishLoopVersion({
      command: {
        commandId: `${commandId}:publish`,
        correlationId: commandId,
        actor: { type: "user", id: definition.ownerUserId },
        payload: {},
        issuedAt: new Date(),
      },
      loopDefinitionId: definition.id,
      versionId,
      nextVersion: (definition.latestPublishedVersion?.versionNumber ?? 0) + 1,
      expectedDraftRevision: saved.draftRevision,
      graph: repaired,
    });
    const activated = await activateLoopVersion({
      command: {
        commandId: `${commandId}:activate`,
        correlationId: commandId,
        actor: { type: "user", id: definition.ownerUserId },
        payload: {},
        issuedAt: new Date(),
      },
      loopDefinitionId: definition.id,
      activeVersionId: published.versionId,
      expectedDraftRevision: saved.draftRevision,
    });
    console.log(JSON.stringify({ phase: "applied", saved, published, activated }, null, 2));
  } finally {
    await prisma.$disconnect();
  }
}

if (process.env.HT_REPAIR_RUN === "1" || (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)) {
  await main();
}
