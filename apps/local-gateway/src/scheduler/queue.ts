import { z } from "zod";

export interface QueueEntry {
  taskId: string;
  projectId: string;
  projectSlug: string;
  haGroupId: string;
  priority: number;
  enqueuedAt: string;
  idempotencyKey: string;
  modelRouteRef: string;
  modelPolicy: {
    provider: string;
    model: string;
    siteId?: string | undefined;
    reasoningEffort?: string | undefined;
    fallback: "compatible_channel_only";
  };
  workflowVersionRef: string;
  pluginVersionRefs: readonly string[];
  credentialRequirements: readonly QueueCredentialRequirement[];
  taskShortId: string;
  budgetVersion: number;
  budgetLimitMicroUsd?: number | undefined;
  dueAt?: string | undefined;
}

export interface QueueCredentialRequirement {
  name: string;
  purpose: "database" | "git" | "license" | "mcp" | "other";
  version: number;
}

const queueCredentialRequirementSchema = z.object({
  name: z.string().trim().min(1).max(191),
  purpose: z.enum(["database", "git", "license", "mcp", "other"]),
  version: z.number().int().positive(),
}).strict();

export interface DispatchQueue {
  enqueue(candidate: QueueEntry): Promise<QueueEntry>;
  dequeue(input: { haGroupId: string; now: Date }): Promise<QueueEntry | null>;
  peek(input: { haGroupId: string; now: Date }): Promise<QueueEntry | null>;
  remove(idempotencyKey: string): Promise<boolean>;
  size(): Promise<number>;
}

export function createDispatchQueue(): DispatchQueue {
  const entries = new Map<string, QueueEntry>();

  return {
    async enqueue(candidate: QueueEntry): Promise<QueueEntry> {
      const existing = entries.get(candidate.idempotencyKey);
      if (existing) return { ...existing };
      const stored = { ...candidate };
      entries.set(candidate.idempotencyKey, stored);
      return { ...stored };
    },
    async peek(input: { haGroupId: string; now: Date }): Promise<QueueEntry | null> {
      const candidates = [...entries.values()]
        .filter((entry) => entry.haGroupId === input.haGroupId
          && (entry.dueAt === undefined || Date.parse(entry.dueAt) <= input.now.getTime()))
        .sort((left, right) => right.priority - left.priority
          || Date.parse(left.enqueuedAt) - Date.parse(right.enqueuedAt)
          || left.idempotencyKey.localeCompare(right.idempotencyKey));
      const next = candidates[0];
      return next ? { ...next } : null;
    },
    async dequeue(input: { haGroupId: string; now: Date }): Promise<QueueEntry | null> {
      const next = await this.peek(input);
      if (!next) return null;
      entries.delete(next.idempotencyKey);
      return next;
    },
    async remove(idempotencyKey: string): Promise<boolean> {
      return entries.delete(idempotencyKey);
    },
    async size(): Promise<number> {
      return entries.size;
    },
  };
}

export function queueEntryFromIntent(intent: {
  taskId: string;
  projectId: string;
  projectSlug: string;
  haGroupId: string;
  priority: number;
  idempotencyKey: string;
  modelRouteRef: string;
  modelPolicy: QueueEntry["modelPolicy"];
  workflowVersionRef: string;
  pluginVersionRefs: readonly string[];
  credentialRequirements: readonly QueueCredentialRequirement[];
  taskShortId: string;
  budgetVersion: number;
  budgetLimitMicroUsd?: number | undefined;
  dueAt?: string | undefined;
}, enqueuedAt: Date): QueueEntry {
  const credentialRequirements = z.array(queueCredentialRequirementSchema).max(128)
    .safeParse(intent.credentialRequirements);
  if (!credentialRequirements.success) {
    throw new Error("credential_requirements_invalid");
  }
  return {
    taskId: intent.taskId,
    projectId: intent.projectId,
    projectSlug: intent.projectSlug,
    haGroupId: intent.haGroupId,
    priority: intent.priority,
    enqueuedAt: enqueuedAt.toISOString(),
    idempotencyKey: intent.idempotencyKey,
    modelRouteRef: intent.modelRouteRef,
    modelPolicy: { ...intent.modelPolicy },
    workflowVersionRef: intent.workflowVersionRef,
    pluginVersionRefs: [...intent.pluginVersionRefs],
    credentialRequirements: credentialRequirements.data.map((requirement) => ({ ...requirement })),
    taskShortId: intent.taskShortId,
    budgetVersion: intent.budgetVersion,
    budgetLimitMicroUsd: intent.budgetLimitMicroUsd ?? 0,
    ...(intent.dueAt === undefined ? {} : { dueAt: intent.dueAt }),
  };
}
