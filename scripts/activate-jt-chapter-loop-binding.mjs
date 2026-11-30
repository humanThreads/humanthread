#!/usr/bin/env node
/** Points the JT chapter-production binding at the latest migrated Loop version. */
import { pathToFileURL } from "node:url";

const LOOP_DEFINITION_ID = "loop_definition_0b856c19e08b7d41617210b0cb94b9ca5fe6fdc33c4abcad5aaf89426f482c35";
const FIRST_AGENT_NODE_KEY = "agent-action-3";

export function alignJtChapterWorkerStages(configuration, graph) {
  if (configuration === null || configuration === undefined) return undefined;
  if (!configuration || typeof configuration !== "object" || Array.isArray(configuration)) {
    throw new Error("Chapter Loop Worker stage configuration is invalid");
  }
  const agentKeys = new Set((graph?.nodes ?? [])
    .filter((node) => node?.type === "agent_action")
    .map((node) => node.key));
  return Object.fromEntries(Object.entries(configuration).filter(([nodeKey]) => agentKeys.has(nodeKey)));
}

export function resolveJtChapterBindingTarget(version, requestedVersionId) {
  if (!version || typeof version !== "object") throw new Error("Chapter Loop published version not found");
  if (typeof version.id !== "string" || !version.id) throw new Error("Chapter Loop version id is invalid");
  if (requestedVersionId && requestedVersionId !== version.id) {
    throw new Error(`Requested version ${requestedVersionId} is not the latest published version ${version.id}`);
  }
  if (version.status !== "published") throw new Error("Chapter Loop target version is not published");
  const node = version.graph?.nodes?.find((candidate) => candidate?.key === FIRST_AGENT_NODE_KEY);
  if (node?.type !== "platform_action" || node.executionTarget !== "worker" || node.action !== "worker.git.sync") {
    throw new Error(`Chapter Loop first Agent must be the platform Git sync node (${FIRST_AGENT_NODE_KEY})`);
  }
  return version;
}

async function main() {
  const apply = process.argv.includes("--apply") || process.env.HT_REPAIR_APPLY === "1";
  const requestedVersionId = process.argv.find((argument) => argument.startsWith("--version-id="))?.slice("--version-id=".length);
  const { prisma, upsertProjectLoopBinding } = await import("/app/packages/db/dist/index.js");
  try {
    const definition = await prisma.loopDefinition.findUnique({
      where: { id: LOOP_DEFINITION_ID },
      select: {
        latestPublishedVersion: {
          select: { id: true, versionNumber: true, status: true, graph: true },
        },
      },
    });
    const target = resolveJtChapterBindingTarget(definition?.latestPublishedVersion, requestedVersionId);
    const binding = await prisma.projectLoopBinding.findFirst({
      where: { loopDefinitionId: LOOP_DEFINITION_ID, status: "enabled" },
      select: {
        id: true, projectId: true, activeVersionId: true, version: true, status: true,
        triggerPolicy: true, parameterOverrides: true, notificationPolicy: true,
        automationGrantIds: true, allowedAgentProfileIds: true, allowedProviders: true,
        workerStageConfigurations: true, createdByUserId: true,
      },
    });
    if (!binding) throw new Error("Enabled Loop binding not found");
    const plan = {
      bindingId: binding.id,
      from: binding.activeVersionId,
      to: target.id,
      versionNumber: target.versionNumber,
      expectedVersion: binding.version,
    };
    console.log(JSON.stringify({ phase: "plan", plan }, null, 2));
    if (binding.activeVersionId === target.id) {
      console.log(JSON.stringify({ phase: "already-active" }));
      return;
    }
    if (!apply) {
      console.log(JSON.stringify({ phase: "dry-run", applied: false }));
      return;
    }
    const workerStageConfigurations = alignJtChapterWorkerStages(
      binding.workerStageConfigurations,
      target.graph,
    );
    const result = await upsertProjectLoopBinding({
      command: {
        commandId: `repair:jt-chapter-binding:${binding.version}`,
        correlationId: "repair:jt-chapter-human-gate",
        actor: { type: "user", id: binding.createdByUserId },
        payload: { operation: "upsert_loop_binding", bindingId: binding.id },
        issuedAt: new Date(),
      },
      bindingId: binding.id,
      projectId: binding.projectId,
      loopDefinitionId: LOOP_DEFINITION_ID,
      activeVersionId: target.id,
      status: "enabled",
      triggerPolicy: binding.triggerPolicy,
      parameterOverrides: binding.parameterOverrides,
      notificationPolicy: binding.notificationPolicy,
      automationGrantIds: binding.automationGrantIds,
      allowedAgentProfileIds: binding.allowedAgentProfileIds,
      allowedProviders: binding.allowedProviders,
      ...(workerStageConfigurations === undefined ? {} : { workerStageConfigurations }),
      createdByUserId: binding.createdByUserId,
      expectedVersion: binding.version,
    });
    console.log(JSON.stringify({ phase: "applied", result }, null, 2));
  } finally {
    await prisma.$disconnect();
  }
}

if (process.env.HT_REPAIR_RUN === "1" || (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)) {
  await main();
}
