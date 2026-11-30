/**
 * 日志集中清理（设计文档 §7.3）：策略 → 预演 → 执行（先归档后删除）→ 不可删审计。
 * 运行中任务的当前 Attempt 永不进入候选；按 cleanupId 幂等。
 */

export interface LogAttemptMeta {
  readonly attemptKey: string;
  readonly taskShortId: string;
  readonly projectSlug: string;
  readonly path: string;
  readonly bytes: number;
  readonly files: number;
  readonly startedAt: string;
  readonly endedAt?: string;
  readonly state: "running" | "completed" | "failed";
  readonly archived: boolean;
}

export interface CleanupWindow {
  readonly start: string;
  readonly end: string;
}

export interface CleanupPolicy {
  readonly retentionDays: number;
  readonly projectCapacityBytes: number;
  readonly keepAttemptsPerTask: number;
  readonly window: CleanupWindow;
  readonly coldArchivePrefix?: string;
}

export const DEFAULT_CLEANUP_POLICY: CleanupPolicy = {
  retentionDays: 30,
  projectCapacityBytes: 20 * 1024 ** 3,
  keepAttemptsPerTask: 3,
  window: { start: "02:00", end: "04:00" },
};

const TIME_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/u;

export function parseCleanupPolicy(input: unknown): CleanupPolicy {
  const source = (input ?? {}) as Record<string, unknown>;
  const window = (source.window ?? DEFAULT_CLEANUP_POLICY.window) as CleanupWindow;
  const policy: CleanupPolicy = {
    retentionDays: numberOr(source.retentionDays, DEFAULT_CLEANUP_POLICY.retentionDays),
    projectCapacityBytes: numberOr(source.projectCapacityBytes, DEFAULT_CLEANUP_POLICY.projectCapacityBytes),
    keepAttemptsPerTask: numberOr(source.keepAttemptsPerTask, DEFAULT_CLEANUP_POLICY.keepAttemptsPerTask),
    window: {
      start: typeof window.start === "string" ? window.start : "",
      end: typeof window.end === "string" ? window.end : "",
    },
    ...(typeof source.coldArchivePrefix === "string" && source.coldArchivePrefix.trim()
      ? { coldArchivePrefix: source.coldArchivePrefix.trim() }
      : {}),
  };
  if (!Number.isSafeInteger(policy.retentionDays) || policy.retentionDays < 1
    || !Number.isSafeInteger(policy.projectCapacityBytes) || policy.projectCapacityBytes < 0
    || !Number.isSafeInteger(policy.keepAttemptsPerTask) || policy.keepAttemptsPerTask < 1
    || !TIME_PATTERN.test(policy.window.start) || !TIME_PATTERN.test(policy.window.end)) {
    throw Object.assign(new Error("清理策略不合法"), { code: "cleanup_policy_invalid" });
  }
  return policy;
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" ? value : fallback;
}

function minutesOf(time: string): number {
  const [hours, minutes] = time.split(":").map(Number);
  return hours! * 60 + minutes!;
}

export function isWithinCleanupWindow(now: Date, window: CleanupWindow): boolean {
  const start = minutesOf(window.start);
  const end = minutesOf(window.end);
  const current = now.getHours() * 60 + now.getMinutes();
  return start <= end
    ? current >= start && current < end
    : current >= start || current < end;
}

export type CleanupReason = "retention" | "capacity" | "attempt_retention";

export interface CleanupCandidate {
  readonly attemptKey: string;
  readonly taskShortId: string;
  readonly projectSlug: string;
  readonly path: string;
  readonly bytes: number;
  readonly action: "delete" | "archive_delete";
  readonly reason: CleanupReason;
  readonly archiveTarget?: string;
}

export interface CleanupSkip {
  readonly attemptKey: string;
  readonly reason: "running" | "no_end_time" | "already_archived";
}

export interface CleanupPlan {
  readonly candidates: readonly CleanupCandidate[];
  readonly skipped: readonly CleanupSkip[];
  readonly plannedBytes: number;
  readonly affectedTasks: number;
  readonly affectedProjects: number;
  readonly oldestAt: string | null;
}

export function planLogCleanup(input: {
  now: Date;
  policy: CleanupPolicy;
  attempts: readonly LogAttemptMeta[];
  runningAttemptKeys?: readonly string[];
}): CleanupPlan {
  const running = new Set(input.runningAttemptKeys ?? []);
  const skipped: CleanupSkip[] = [];
  const candidates = new Map<string, CleanupCandidate>();
  const cutoff = input.now.getTime() - input.policy.retentionDays * 24 * 60 * 60 * 1000;

  const add = (attempt: LogAttemptMeta, reason: CleanupReason): void => {
    if (candidates.has(attempt.attemptKey)) return;
    const action = input.policy.coldArchivePrefix ? "archive_delete" as const : "delete" as const;
    candidates.set(attempt.attemptKey, {
      attemptKey: attempt.attemptKey,
      taskShortId: attempt.taskShortId,
      projectSlug: attempt.projectSlug,
      path: attempt.path,
      bytes: attempt.bytes,
      action,
      reason,
      ...(input.policy.coldArchivePrefix
        ? { archiveTarget: `${input.policy.coldArchivePrefix}${attempt.path}` }
        : {}),
    });
  };

  const eligible: LogAttemptMeta[] = [];
  for (const attempt of input.attempts) {
    if (running.has(attempt.attemptKey) || attempt.state === "running") {
      skipped.push({ attemptKey: attempt.attemptKey, reason: "running" });
      continue;
    }
    if (!attempt.endedAt) {
      skipped.push({ attemptKey: attempt.attemptKey, reason: "no_end_time" });
      continue;
    }
    eligible.push(attempt);
  }

  const byTask = new Map<string, LogAttemptMeta[]>();
  for (const attempt of eligible) {
    byTask.set(attempt.taskShortId, [...(byTask.get(attempt.taskShortId) ?? []), attempt]);
  }
  for (const attempts of byTask.values()) {
    const ordered = [...attempts].sort((left, right) => Date.parse(right.startedAt) - Date.parse(left.startedAt));
    for (const attempt of ordered.slice(input.policy.keepAttemptsPerTask)) {
      add(attempt, "attempt_retention");
    }
  }

  for (const attempt of eligible) {
    if (Date.parse(attempt.endedAt!) < cutoff) add(attempt, "retention");
  }

  const byProject = new Map<string, LogAttemptMeta[]>();
  for (const attempt of eligible) {
    byProject.set(attempt.projectSlug, [...(byProject.get(attempt.projectSlug) ?? []), attempt]);
  }
  for (const attempts of byProject.values()) {
    let remaining = attempts
      .filter((attempt) => !candidates.has(attempt.attemptKey))
      .reduce((sum, attempt) => sum + attempt.bytes, 0);
    if (remaining <= input.policy.projectCapacityBytes) continue;
    const ordered = [...attempts]
      .filter((attempt) => !candidates.has(attempt.attemptKey))
      .sort((left, right) => Date.parse(left.startedAt) - Date.parse(right.startedAt));
    for (const attempt of ordered) {
      if (remaining <= input.policy.projectCapacityBytes) break;
      add(attempt, "capacity");
      remaining -= attempt.bytes;
    }
  }

  const planned = [...candidates.values()];
  return {
    candidates: planned,
    skipped,
    plannedBytes: planned.reduce((sum, candidate) => sum + candidate.bytes, 0),
    affectedTasks: new Set(planned.map((candidate) => candidate.taskShortId)).size,
    affectedProjects: new Set(planned.map((candidate) => candidate.projectSlug)).size,
    oldestAt: planned.length === 0
      ? null
      : planned
        .map((candidate) => input.attempts.find((attempt) => attempt.attemptKey === candidate.attemptKey)?.startedAt ?? "")
        .filter(Boolean)
        .sort()[0] ?? null,
  };
}

export interface CleanupAuditItem {
  readonly path: string;
  readonly bytes: number;
  readonly action: CleanupCandidate["action"];
  readonly status: "deleted" | "failed";
  readonly error?: string;
}

export interface CleanupAuditEntry {
  readonly cleanupId: string;
  readonly scope: string;
  readonly policy: CleanupPolicy;
  readonly operator: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly plannedBytes: number;
  readonly deletedBytes: number;
  readonly archived: boolean;
  readonly status: "completed" | "partial" | "dry_run";
  readonly error?: string;
  readonly items: readonly CleanupAuditItem[];
}

export type ExecuteCleanupResult =
  | {
    ok: true;
    status: "completed" | "dry_run";
    deletedBytes: number;
    archived: boolean;
    items: readonly CleanupAuditItem[];
    audit: CleanupAuditEntry;
  }
  | { ok: false; code: "cleanup_duplicate" }
  | { ok: false; status: "partial"; deletedBytes: number; archived: boolean; items: readonly CleanupAuditItem[]; audit: CleanupAuditEntry };

export async function executeLogCleanup(input: {
  cleanupId: string;
  scope: string;
  policy: CleanupPolicy;
  plan: CleanupPlan;
  operator: string;
  dryRun: boolean;
  priorCleanupIds: readonly string[];
  archive: (candidate: CleanupCandidate) => Promise<void>;
  remove: (candidate: CleanupCandidate) => Promise<void>;
  recordAudit: (entry: CleanupAuditEntry) => Promise<void>;
  now?: Date;
}): Promise<ExecuteCleanupResult> {
  if (input.priorCleanupIds.includes(input.cleanupId)) {
    return { ok: false, code: "cleanup_duplicate" };
  }
  const startedAt = (input.now ?? new Date()).toISOString();
  const items: CleanupAuditItem[] = [];
  let deletedBytes = 0;
  let archived = false;
  let partial = false;

  for (const candidate of input.plan.candidates) {
    if (input.dryRun) {
      items.push({ path: candidate.path, bytes: candidate.bytes, action: candidate.action, status: "deleted" });
      continue;
    }
    try {
      if (candidate.action === "archive_delete") {
        await input.archive(candidate);
        archived = true;
      }
      await input.remove(candidate);
      deletedBytes += candidate.bytes;
      items.push({ path: candidate.path, bytes: candidate.bytes, action: candidate.action, status: "deleted" });
    } catch (error) {
      partial = true;
      const archiveFailed = candidate.action === "archive_delete";
      items.push({
        path: candidate.path,
        bytes: candidate.bytes,
        action: candidate.action,
        status: "failed",
        error: archiveFailed ? "archive_failed" : "delete_failed",
      });
      void error;
    }
  }

  const status: CleanupAuditEntry["status"] = input.dryRun ? "dry_run" : partial ? "partial" : "completed";
  const audit: CleanupAuditEntry = {
    cleanupId: input.cleanupId,
    scope: input.scope,
    policy: input.policy,
    operator: input.operator,
    startedAt,
    finishedAt: (input.now ?? new Date()).toISOString(),
    plannedBytes: input.plan.plannedBytes,
    deletedBytes: input.dryRun ? 0 : deletedBytes,
    archived,
    status,
    items,
  };
  await input.recordAudit(audit);

  if (input.dryRun) {
    return { ok: true, status: "dry_run", deletedBytes: 0, archived: false, items, audit };
  }
  if (partial) {
    return { ok: false, status: "partial", deletedBytes, archived, items, audit };
  }
  return { ok: true, status: "completed", deletedBytes, archived, items, audit };
}
