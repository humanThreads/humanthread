export interface AttemptQueueEntry {
  attemptId: string;
  taskId: string;
  projectId: string;
  haGroupId: string;
  priority: number;
  enqueuedAt: string;
  idempotencyKey: string;
  modelRouteRef: string;
  leaseGeneration: number;
  slotId?: string;
}

export type AttemptQueueErrorCode =
  | "attempt_identity_conflict"
  | "attempt_idempotency_conflict"
  | "attempt_slot_conflict"
  | "attempt_invalid_entry";

export class AttemptQueueError extends Error {
  readonly code: AttemptQueueErrorCode;

  constructor(code: AttemptQueueErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "AttemptQueueError";
    this.code = code;
  }
}

export interface AttemptQueue {
  enqueue(entry: AttemptQueueEntry): Promise<AttemptQueueEntry>;
  peek(input: { haGroupId: string; now: Date }): Promise<AttemptQueueEntry | null>;
  dequeue(input: { haGroupId: string; now: Date }): Promise<AttemptQueueEntry | null>;
  remove(attemptId: string): Promise<boolean>;
  size(): Promise<number>;
  list(): Promise<readonly AttemptQueueEntry[]>;
}

function clone(entry: AttemptQueueEntry): AttemptQueueEntry {
  return { ...entry };
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function validate(entry: AttemptQueueEntry): void {
  if (!/^[a-z0-9-]{1,64}$/u.test(entry.attemptId) || !entry.taskId.trim() || !entry.projectId.trim()
    || !/^[0-9a-f]{32}$/u.test(entry.haGroupId) || !entry.idempotencyKey.trim() || !entry.modelRouteRef.trim()
    || !Number.isInteger(entry.priority) || !Number.isInteger(entry.leaseGeneration) || entry.leaseGeneration < 1
    || Number.isNaN(Date.parse(entry.enqueuedAt))) {
    throw new AttemptQueueError("attempt_invalid_entry", "调度条目无效");
  }
}

export function createAttemptQueue(): AttemptQueue {
  const attempts = new Map<string, AttemptQueueEntry>();
  const idempotency = new Map<string, string>();

  return {
    async enqueue(candidate) {
      validate(candidate);
      const existing = attempts.get(candidate.attemptId);
      if (existing) {
        if (canonical(existing) !== canonical(candidate)) throw new AttemptQueueError("attempt_identity_conflict", "尝试已存在不同载荷");
        return clone(existing);
      }
      const idempotencyOwner = idempotency.get(candidate.idempotencyKey);
      if (idempotencyOwner && idempotencyOwner !== candidate.attemptId) {
        throw new AttemptQueueError("attempt_idempotency_conflict", "幂等键已被其他尝试占用");
      }
      if (candidate.slotId && [...attempts.values()].some((entry) => entry.slotId === candidate.slotId)) {
        throw new AttemptQueueError("attempt_slot_conflict", "槽位已被其他尝试占用");
      }
      const stored = clone(candidate);
      attempts.set(stored.attemptId, stored);
      idempotency.set(stored.idempotencyKey, stored.attemptId);
      return clone(stored);
    },
    async peek({ haGroupId }) {
      const next = [...attempts.values()]
        .filter((entry) => entry.haGroupId === haGroupId)
        .sort((left, right) => right.priority - left.priority
          || Date.parse(left.enqueuedAt) - Date.parse(right.enqueuedAt)
          || left.attemptId.localeCompare(right.attemptId))[0];
      return next ? clone(next) : null;
    },
    async dequeue(input) {
      const next = await this.peek(input);
      if (!next) return null;
      attempts.delete(next.attemptId);
      idempotency.delete(next.idempotencyKey);
      return next;
    },
    async remove(attemptId) {
      const existing = attempts.get(attemptId);
      if (!existing) return false;
      attempts.delete(attemptId);
      idempotency.delete(existing.idempotencyKey);
      return true;
    },
    async size() {
      return attempts.size;
    },
    async list() {
      return [...attempts.values()].map(clone);
    },
  };
}
