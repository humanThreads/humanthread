import { createHash } from "node:crypto";

export type LegacyLoopNodeKind = "agent" | "human" | "gate" | "platform" | "handoff";

export interface LegacyLoopNode {
  key: string;
  name: string;
  kind: LegacyLoopNodeKind;
  roleKey?: string;
  dependsOn: readonly string[];
  inputs: readonly string[];
  outputs: readonly string[];
  promptRef?: string;
}

export interface LegacyLoopRole {
  key: string;
  name: string;
  kind: "agent" | "human";
}

export interface LegacyLoopDefinition {
  id: string;
  versionId: string;
  projectId: string;
  name: string;
  status: "draft" | "published" | "archived";
  roles: readonly LegacyLoopRole[];
  nodes: readonly LegacyLoopNode[];
  bindings: ReadonlyArray<{ id: string; status: "enabled" | "disabled" }>;
}

export interface MigratedCapabilityDraft {
  id: string;
  sourceNodeKey: string;
  name: string;
  kind: "capability";
  sourceDigest: string;
  promptRef?: string;
}

export interface MigratedPolicyDraft {
  id: string;
  sourceNodeKey: string;
  name: string;
  kind: "acceptance_policy";
  sourceDigest: string;
}

export interface BlockedLegacyNode {
  sourceNodeKey: string;
  name: string;
  reason: "external_side_effect" | "handoff" | "unsupported_node";
  sourceDigest: string;
}

export interface MigratedRosterDraft {
  id: string;
  name: string;
  roles: Array<{ key: string; name: string; kind: "agent" | "human"; sourceDigest: string }>;
}

export interface LegacyLoopMigrationPlan {
  migrationId: string;
  sourceDigest: string;
  capabilities: MigratedCapabilityDraft[];
  policies: MigratedPolicyDraft[];
  blocked: BlockedLegacyNode[];
  roster: MigratedRosterDraft;
  history: { loopId: string; versionId: string; readOnly: true };
  writeDisabled: true;
  rollbackSnapshot: { status: LegacyLoopDefinition["status"] };
}

const md5 = (parts: readonly string[]): string => createHash("md5").update(parts.join("\0")).digest("hex");

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function planLegacyLoopMigration(input: {
  definition: LegacyLoopDefinition;
  now: string;
}): LegacyLoopMigrationPlan {
  if (Number.isNaN(Date.parse(input.now))) throw new Error("legacy_loop_migration_invalid: now");
  const definition = input.definition;
  if (!definition.id.trim() || !definition.versionId.trim() || !definition.projectId.trim()) {
    throw new Error("legacy_loop_migration_invalid: identity");
  }
  const sourceDigest = createHash("sha256").update(canonical(definition)).digest("hex");
  const capabilities: MigratedCapabilityDraft[] = [];
  const policies: MigratedPolicyDraft[] = [];
  const blocked: BlockedLegacyNode[] = [];
  for (const node of definition.nodes) {
    const id = md5(["humanthread.legacy-loop.capability", definition.projectId, definition.versionId, node.key]);
    if (node.kind === "agent" || node.kind === "human") {
      capabilities.push({
        id, sourceNodeKey: node.key, name: node.name, kind: "capability", sourceDigest,
        ...(node.promptRef ? { promptRef: node.promptRef } : {}),
      });
    } else if (node.kind === "gate") {
      policies.push({ id, sourceNodeKey: node.key, name: node.name, kind: "acceptance_policy", sourceDigest });
    } else {
      blocked.push({
        sourceNodeKey: node.key, name: node.name, sourceDigest,
        reason: node.kind === "platform" ? "external_side_effect" : node.kind === "handoff" ? "handoff" : "unsupported_node",
      });
    }
  }
  return {
    migrationId: md5(["humanthread.legacy-loop.migration", definition.projectId, definition.versionId, sourceDigest]),
    sourceDigest,
    capabilities,
    policies,
    blocked,
    roster: {
      id: md5(["humanthread.legacy-loop.roster", definition.projectId, definition.versionId]),
      name: `${definition.name}名册`,
      roles: definition.roles.map((role) => ({
        key: role.key, name: role.name, kind: role.kind,
        sourceDigest: md5(["humanthread.legacy-loop.role", definition.versionId, role.key]),
      })),
    },
    history: { loopId: definition.id, versionId: definition.versionId, readOnly: true },
    writeDisabled: true,
    rollbackSnapshot: { status: definition.status },
  };
}

export function verifyLegacyLoopMigration(
  plan: LegacyLoopMigrationPlan,
  existing: { existingCapabilityIds: readonly string[] },
): { ok: boolean; duplicates: string[] } {
  const duplicates = plan.capabilities
    .map((capability) => capability.id)
    .filter((id) => existing.existingCapabilityIds.includes(id));
  return { ok: duplicates.length === 0, duplicates };
}

export function rollbackLegacyLoopMigration(plan: LegacyLoopMigrationPlan): {
  legacyStatus: LegacyLoopDefinition["status"];
  writeDisabled: false;
  reason: "rollback";
} {
  return { legacyStatus: plan.rollbackSnapshot.status, writeDisabled: false, reason: "rollback" };
}
