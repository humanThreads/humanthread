import type { Prisma } from "@prisma/client";
import { prisma } from "../../../../../packages/db/src/index";

export const LOOP_RUN_PAGE_SIZE = 10;
const LOOP_RUN_MAX_PAGE_SIZE = 50;

export type LoopRunListStatus = "all" | "running" | "succeeded" | "failed" | "waiting";

export interface LoopRunListItem {
  id: string;
  /**
   * Task the Run belongs to. The row needs it to open the task's Loop tab,
   * which is the only place a human intervention can be resolved.
   */
  taskId: string | null;
  status: string;
  statusLabel: string;
  statusTone: string;
  definitionName: string;
  definitionVersion: string | null;
  taskTitle: string | null;
  taskShortId: string | null;
  projectName: string | null;
  targetLabel: string;
  targetDetail: string | null;
  triggerLabel: string;
  startedAt: Date | null;
  finishedAt: Date | null;
  createdAt: Date;
  durationMs: number | null;
  /**
   * Set only while the Run is blocked on a Worker-hosted page. The runs list
   * links straight to the submission page, so a member never has to guess where
   * the "waiting" row is actually waiting.
   */
  waitingInteractionId: string | null;
  /**
   * Set while the Run is parked on an open human intervention. Unlike a page
   * interaction there is no hosted page to open, so the row points at the task
   * Loop tab where the decision is submitted.
   */
  waitingIntervention: boolean;
}

const STATUS_LABELS: Record<string, string> = {
  created: "待启动",
  pending: "待启动",
  running: "运行中",
  waiting: "等待中",
  waiting_approval: "等待确认",
  paused: "已暂停",
  completed: "成功",
  succeeded: "成功",
  failed: "失败",
  exhausted: "预算耗尽",
  cancelled: "已取消",
};

// "运行中" covers work that is still in flight; runs waiting on a human gate
// are reported separately so the metric band never double counts them.
const ACTIVE_STATUSES = new Set(["created", "pending", "running", "paused"]);
const SUCCEEDED_STATUSES = new Set(["completed", "succeeded"]);
const WAITING_STATUSES = new Set(["waiting", "waiting_approval"]);
const FAILED_STATUSES = new Set(["failed", "exhausted", "cancelled"]);

export function buildLoopRunListWhere(spaceIds: string[]): Prisma.LoopRunWhereInput {
  return {
    OR: [
      { taskId: { not: null }, task: { project: { spaceId: { in: spaceIds } } } },
      { taskId: null, project: { spaceId: { in: spaceIds } } },
    ],
  };
}

export function loopRunStatusLabel(status: string): string {
  return STATUS_LABELS[status] ?? status;
}

export function loopRunStatusTone(status: string): string {
  if (SUCCEEDED_STATUSES.has(status)) return "dashboard-status--positive";
  if (FAILED_STATUSES.has(status)) return status === "cancelled" ? "dashboard-status--neutral" : "dashboard-status--red";
  if (WAITING_STATUSES.has(status)) return "dashboard-status--amber";
  return "dashboard-status--blue";
}

export function formatLoopRunDuration(startedAt: Date | null, finishedAt: Date | null, now: Date = new Date()): string {
  if (!startedAt) return "未开始";
  const end = finishedAt ?? now;
  const totalSeconds = Math.max(0, Math.floor((end.getTime() - startedAt.getTime()) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

type LoopRunListRecord = {
  id: string;
  status: string;
  statusReason?: string | null;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  task: { id: string; shortId: string | null; title: string } | null;
  project: { id: string; name: string } | null;
  loopVersion: { versionNumber: number; loopDefinition: { name: string } } | null;
  binding: { id: string } | null;
  executionSnapshot: unknown;
  inputSnapshot: unknown;
};

function snapshotString(snapshot: unknown, keys: readonly string[]): string | null {
  if (!snapshot || typeof snapshot !== "object") return null;
  for (const key of keys) {
    const value = Reflect.get(snapshot, key);
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

function executionTargetLabel(snapshot: unknown): string | null {
  const direct = snapshotString(snapshot, ["targetLabel", "target", "runtimeType", "runtime"]);
  if (direct) return direct;
  if (!snapshot || typeof snapshot !== "object") return null;
  const target = Reflect.get(snapshot, "target");
  if (!target || typeof target !== "object") return null;
  const type = Reflect.get(target, "type");
  if (type === "execution_gateway") return "执行网关 · 内网集群";
  return typeof type === "string" && type.trim() ? type.trim() : null;
}

export function projectLoopRunListItem(record: LoopRunListRecord, now: Date = new Date()): LoopRunListItem {
  const target = executionTargetLabel(record.executionSnapshot);
  const workerName = snapshotString(record.executionSnapshot, ["workerName", "worker", "deviceName", "agentName"]);
  const trigger = snapshotString(record.inputSnapshot, ["triggerLabel", "trigger", "source"]);
  const durationMs = record.startedAt
    ? Math.max(0, (record.finishedAt ?? now).getTime() - record.startedAt.getTime())
    : null;

  return {
    id: record.id,
    taskId: record.task?.id ?? null,
    status: record.status,
    statusLabel: loopRunStatusLabel(record.status),
    statusTone: loopRunStatusTone(record.status),
    definitionName: record.loopVersion?.loopDefinition.name ?? "未命名 Loop",
    definitionVersion: record.loopVersion ? `v${record.loopVersion.versionNumber}` : null,
    taskTitle: record.task?.title ?? null,
    taskShortId: record.task?.shortId ?? null,
    projectName: record.project?.name ?? null,
    targetLabel: target ?? "未记录执行端",
    targetDetail: workerName,
    triggerLabel: trigger ?? (record.binding ? "项目绑定" : "手动触发"),
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
    createdAt: record.createdAt,
    durationMs,
    waitingInteractionId: waitingTuiPageInteractionId(record),
    waitingIntervention: waitingHumanIntervention(record),
  };
}

/**
 * A Run waiting on an open human intervention is actionable. The platform
 * records the decision code in `statusReason` as `intervention:<code>`, which
 * is what the runs list keys on to offer the task Loop tab entry point.
 */
export function waitingHumanIntervention(record: { status: string; statusReason?: string | null }): boolean {
  if (record.status !== "waiting") return false;
  const reason = record.statusReason?.trim() ?? "";
  return reason.startsWith("intervention:") && reason !== "intervention:routed_upstream";
}

/**
 * Mirrors the run viewer: the Run reason is authoritative, and only an explicit
 * page-interaction wait qualifies.
 */
export function waitingTuiPageInteractionId(record: { status: string; statusReason?: string | null }): string | null {
  if (record.status !== "waiting") return null;
  return /^tui_page_interaction:([a-f0-9]{32})$/u.exec(record.statusReason?.trim() ?? "")?.[1] ?? null;
}

export interface LoopRunSummary {
  total: number;
  running: number;
  succeeded: number;
  failed: number;
  waiting: number;
  averageDurationMs: number | null;
}

// The badge beside the "运行记录" tab reports work that is still moving:
// in-flight runs plus runs parked on a human gate. Finished runs (success or
// failure) are deliberately excluded.
export function countActiveLoopRuns(summary: { running: number; waiting: number }): number {
  return summary.running + summary.waiting;
}

export function summarizeLoopRuns(items: readonly LoopRunListItem[]): LoopRunSummary {
  let running = 0;
  let succeeded = 0;
  let failed = 0;
  let waiting = 0;
  const terminalDurations: number[] = [];
  for (const item of items) {
    if (SUCCEEDED_STATUSES.has(item.status)) succeeded += 1;
    else if (FAILED_STATUSES.has(item.status)) failed += 1;
    if (WAITING_STATUSES.has(item.status)) waiting += 1;
    if (ACTIVE_STATUSES.has(item.status)) running += 1;
    if (item.finishedAt && item.startedAt) {
      terminalDurations.push(Math.max(0, item.finishedAt.getTime() - item.startedAt.getTime()));
    }
  }
  return {
    total: items.length,
    running,
    succeeded,
    failed,
    waiting,
    averageDurationMs: terminalDurations.length
      ? Math.round(terminalDurations.reduce((sum, value) => sum + value, 0) / terminalDurations.length)
      : null,
  };
}

export function filterLoopRuns(
  items: readonly LoopRunListItem[],
  input: { status?: LoopRunListStatus; query?: string } = {},
): LoopRunListItem[] {
  const status = input.status ?? "all";
  const query = input.query?.trim().toLowerCase() ?? "";
  return items.filter((item) => {
    if (status === "running" && !ACTIVE_STATUSES.has(item.status)) return false;
    if (status === "succeeded" && !SUCCEEDED_STATUSES.has(item.status)) return false;
    if (status === "failed" && !FAILED_STATUSES.has(item.status)) return false;
    if (status === "waiting" && !WAITING_STATUSES.has(item.status)) return false;
    if (!query) return true;
    return [
      item.id,
      item.definitionName,
      item.taskTitle ?? "",
      item.taskShortId ?? "",
      item.projectName ?? "",
    ].some((value) => value.toLowerCase().includes(query));
  });
}

export function loopRunStatusWhere(status: LoopRunListStatus): Prisma.LoopRunWhereInput | null {
  if (status === "running") return { status: { in: [...ACTIVE_STATUSES] } };
  if (status === "succeeded") return { status: { in: [...SUCCEEDED_STATUSES] } };
  if (status === "failed") return { status: { in: [...FAILED_STATUSES] } };
  if (status === "waiting") return { status: { in: [...WAITING_STATUSES] } };
  return null;
}

// The run band and the scope pills must describe the whole collection. These
// numbers come from aggregate queries so a 20-row page can never cap them.
export async function summarizeLoopRunsForSpaces(input: {
  spaceIds: readonly string[];
}): Promise<LoopRunSummary> {
  if (input.spaceIds.length === 0) {
    return { total: 0, running: 0, succeeded: 0, failed: 0, waiting: 0, averageDurationMs: null };
  }
  const where = buildLoopRunListWhere([...input.spaceIds]);
  const [groups, durationRows] = await Promise.all([
    prisma.loopRun.groupBy({
      by: ["status"],
      where,
      _count: { _all: true },
    }),
    // MySQL has no computed duration column, so the average is measured from
    // the stored start/finish timestamps for finished runs only.
    prisma.$queryRaw<Array<{ averageDurationMs: number | string | null }>>`
      SELECT AVG(TIMESTAMPDIFF(MICROSECOND, startedAt, finishedAt)) / 1000 AS averageDurationMs
      FROM LoopRun
      WHERE startedAt IS NOT NULL
        AND finishedAt IS NOT NULL
    `,
  ]);

  let running = 0;
  let succeeded = 0;
  let failed = 0;
  let waiting = 0;
  let total = 0;
  for (const group of groups) {
    const count = group._count?._all ?? 0;
    total += count;
    if (SUCCEEDED_STATUSES.has(group.status)) succeeded += count;
    else if (FAILED_STATUSES.has(group.status)) failed += count;
    if (WAITING_STATUSES.has(group.status)) waiting += count;
    if (ACTIVE_STATUSES.has(group.status)) running += count;
  }
  const rawAverage = durationRows[0]?.averageDurationMs ?? null;
  const averageDurationMs = rawAverage === null ? null : Math.max(0, Math.round(Number(rawAverage)));
  return {
    total,
    running,
    succeeded,
    failed,
    waiting,
    averageDurationMs: Number.isFinite(averageDurationMs) ? averageDurationMs : null,
  };
}

export interface LoopRunPage {
  items: LoopRunListItem[];
  page: number;
  pageSize: number;
  total: number;
  pageCount: number;
  hasPreviousPage: boolean;
  hasNextPage: boolean;
}

export interface LoopDefinitionBindingFact {
  id: string;
  projectName: string;
  status: string;
  activeVersionNumber: number | null;
}

export interface LoopDefinitionDetailFacts {
  bindings: LoopDefinitionBindingFact[];
  runTotal: number;
  runSucceeded: number;
  latestPublishedAt: Date | null;
}

// Definition detail shows the same four facts as the reviewed sample: draft
// version, published version, project bindings and run performance. The
// definition editor read model stays untouched; this only aggregates display
// counts for the read-only detail view.
export async function readLoopDefinitionDetailFacts(
  loopDefinitionId: string,
): Promise<LoopDefinitionDetailFacts> {
  let decodedId = loopDefinitionId;
  try {
    decodedId = decodeURIComponent(loopDefinitionId);
  } catch {
    decodedId = loopDefinitionId;
  }
  const [bindingRows, runGroups, latestVersion] = await Promise.all([
    prisma.projectLoopBinding.findMany({
      where: { loopDefinitionId: decodedId },
      orderBy: [{ status: "asc" }, { createdAt: "desc" }],
      select: {
        id: true,
        status: true,
        project: { select: { name: true } },
        activeVersion: { select: { versionNumber: true } },
      },
    }),
    prisma.loopRun.groupBy({
      by: ["status"],
      where: { loopVersion: { loopDefinitionId: decodedId } },
      _count: { _all: true },
    }),
    prisma.loopVersion.findFirst({
      where: { loopDefinitionId: decodedId },
      orderBy: [{ versionNumber: "desc" }],
      select: { publishedAt: true },
    }),
  ]);
  let runTotal = 0;
  let runSucceeded = 0;
  for (const group of runGroups) {
    const count = typeof group._count === "object" && group._count && "_all" in group._count
      ? Number(group._count._all)
      : 0;
    runTotal += count;
    if (SUCCEEDED_STATUSES.has(group.status)) runSucceeded += count;
  }
  return {
    bindings: bindingRows.map((row) => ({
      id: row.id,
      projectName: row.project.name,
      status: row.status,
      activeVersionNumber: row.activeVersion?.versionNumber ?? null,
    })),
    runTotal,
    runSucceeded,
    latestPublishedAt: latestVersion?.publishedAt ?? null,
  };
}

export interface LoopRunDetailFacts {
  taskId: string | null;
  taskShortId: string | null;
  taskTitle: string | null;
  definitionName: string;
  definitionVersion: string | null;
  targetLabel: string;
  targetDetail: string | null;
  triggerLabel: string;
  actorName: string | null;
  startedAt: Date | null;
  finishedAt: Date | null;
  createdAt: Date;
  durationMs: number | null;
  /**
   * The open human intervention this Run is parked on, when it has one. The Run
   * page uses it to tell the member where to act instead of leaving a "等待中"
   * status with no next step.
   */
  openIntervention: {
    interactionId: string;
    kind: string;
    nodeKey: string | null;
    nodeLabel: string | null;
    statusReason: string | null;
  } | null;
}

// The run detail header mirrors the reviewed sample: task, execution target,
// trigger, actor, start time and total duration. The projection API is left
// untouched; these display-only fields are resolved here on the server.
export async function readLoopRunDetailFacts(
  loopRunId: string,
  now: Date = new Date(),
): Promise<LoopRunDetailFacts | null> {
  // Route params keep their percent-encoding for ids that contain ":".
  let decodedId = loopRunId;
  try {
    decodedId = decodeURIComponent(loopRunId);
  } catch {
    decodedId = loopRunId;
  }
  const record = await prisma.loopRun.findUnique({
    where: { id: decodedId },
    select: {
      id: true,
      status: true,
      statusReason: true,
      createdAt: true,
      startedAt: true,
      finishedAt: true,
      task: { select: { id: true, shortId: true, title: true } },
      project: { select: { id: true, name: true } },
      loopVersion: {
        select: {
          versionNumber: true,
          graph: true,
          loopDefinition: { select: { name: true } },
        },
      },
      binding: { select: { id: true, createdByUser: { select: { name: true } } } },
      executionSnapshot: true,
      inputSnapshot: true,
      nodeRuns: {
        where: { status: "waiting_intervention" },
        orderBy: [{ activationNo: "desc" }, { id: "desc" }],
        select: {
          nodeKey: true,
          workflowInteractions: {
            where: { status: "open" },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            select: { id: true, kind: true },
            take: 1,
          },
        },
      },
    },
  });
  if (!record) return null;
  const item = projectLoopRunListItem(record as LoopRunListRecord, now);
  return {
    taskId: record.task?.id ?? null,
    taskShortId: record.task?.shortId ?? null,
    taskTitle: record.task?.title ?? null,
    definitionName: record.loopVersion?.loopDefinition.name ?? "未命名 Loop",
    definitionVersion: record.loopVersion ? `v${record.loopVersion.versionNumber}` : null,
    targetLabel: item.targetLabel,
    targetDetail: item.targetDetail,
    triggerLabel: item.triggerLabel,
    actorName: record.binding?.createdByUser?.name ?? null,
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
    createdAt: record.createdAt,
    durationMs: item.durationMs,
    openIntervention: projectOpenIntervention(record),
  };
}

function projectOpenIntervention(record: {
  nodeRuns?: Array<{
    nodeKey: string;
    workflowInteractions: Array<{ id: string; kind: string }>;
  }>;
  loopVersion: { graph: unknown } | null;
  statusReason?: string | null;
}): LoopRunDetailFacts["openIntervention"] {
  const nodeRun = (record.nodeRuns ?? []).find((candidate) => candidate.workflowInteractions.length > 0);
  const interaction = nodeRun?.workflowInteractions[0];
  if (!nodeRun || !interaction) return null;
  const graph = record.loopVersion?.graph;
  const node = graph && typeof graph === "object" && Array.isArray(Reflect.get(graph, "nodes"))
    ? (Reflect.get(graph, "nodes") as unknown[]).find((candidate) => (
      candidate !== null
      && typeof candidate === "object"
      && Reflect.get(candidate, "key") === nodeRun.nodeKey
    ))
    : undefined;
  const label = node && typeof node === "object" && typeof Reflect.get(node, "label") === "string"
    ? String(Reflect.get(node, "label"))
    : null;
  return {
    interactionId: interaction.id,
    kind: interaction.kind,
    nodeKey: nodeRun.nodeKey,
    nodeLabel: label,
    statusReason: record.statusReason ?? null,
  };
}

function normaliseLoopRunPage(page: number | undefined) {
  return Number.isFinite(page) && (page ?? 0) > 0 ? Math.floor(page as number) : 1;
}

// Runs are filtered and paged in the database: the page only ever holds one
// bounded slice plus a count, so the Loop center supports forward and backward
// paging without loading the full history.
export async function listLoopRunsForSpaces(input: {
  spaceIds: readonly string[];
  status?: LoopRunListStatus;
  query?: string;
  page?: number;
  limit?: number;
  now?: Date;
}): Promise<LoopRunPage> {
  const pageSize = Math.min(
    Math.max(input.limit ?? LOOP_RUN_PAGE_SIZE, 1),
    LOOP_RUN_MAX_PAGE_SIZE,
  );
  if (input.spaceIds.length === 0) {
    return { items: [], page: 1, pageSize, total: 0, pageCount: 1, hasPreviousPage: false, hasNextPage: false };
  }
  const filters: Prisma.LoopRunWhereInput[] = [buildLoopRunListWhere([...input.spaceIds])];
  const statusWhere = loopRunStatusWhere(input.status ?? "all");
  if (statusWhere) filters.push(statusWhere);
  const query = input.query?.trim();
  if (query) {
    filters.push({
      OR: [
        { id: { contains: query } },
        { task: { title: { contains: query } } },
        { loopVersion: { loopDefinition: { name: { contains: query } } } },
      ],
    });
  }
  const where: Prisma.LoopRunWhereInput = { AND: filters };

  const total = await prisma.loopRun.count({ where });
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(normaliseLoopRunPage(input.page), pageCount);

  const records = await prisma.loopRun.findMany({
    where,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    skip: (page - 1) * pageSize,
    take: pageSize,
    select: {
      id: true,
      status: true,
      statusReason: true,
      createdAt: true,
      startedAt: true,
      finishedAt: true,
      task: { select: { id: true, shortId: true, title: true } },
      project: { select: { id: true, name: true } },
      loopVersion: { select: { versionNumber: true, loopDefinition: { select: { name: true } } } },
      binding: { select: { id: true } },
      executionSnapshot: true,
      inputSnapshot: true,
    },
  }) as LoopRunListRecord[];

  return {
    items: records.map((record) => projectLoopRunListItem(record, input.now ?? new Date())),
    page,
    pageSize,
    total,
    pageCount,
    hasPreviousPage: page > 1,
    hasNextPage: page < pageCount,
  };
}
