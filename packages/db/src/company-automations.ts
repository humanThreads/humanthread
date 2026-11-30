import { createHash } from "node:crypto";

import { prisma } from "./prisma";

export interface CompanyAutomationDto {
  id: string;
  name: string;
  status: "active" | "paused" | "degraded";
  workflowVersion: string;
  cron: string;
  timezone: string;
  overlapPolicy: "skip" | "queue" | "cancel-previous";
  misfirePolicy: "run-once" | "skip" | "catch-up";
  concurrency: number;
  budget: string;
  nextRunAt: string | null;
  owner: string;
  projects: Array<{ projectId: string; projectName: string; authorized: boolean; pool: string | null; lastResult: string | null }>;
  occurrences: Array<{ id: string; scheduledFor: string; status: "pending" | "running" | "completed" | "failed" | "partially-failed" | "skipped"; affectedProjects: number; failureSummary: string | null; runHref: string | null }>;
}

interface AutomationDb {
  companyAutomation: { findMany(args: unknown): Promise<Array<Record<string, any>>> };
}

const STATUS = new Set(["active", "paused", "degraded"]);
const OVERLAP = new Set(["skip", "queue", "cancel-previous"]);
const MISFIRE = new Set(["run-once", "skip", "catch-up"]);
const OCCURRENCE = new Set(["pending", "running", "completed", "failed", "partially-failed", "skipped"]);

export async function listCompanyAutomations(input: { companyId: string; db?: AutomationDb }): Promise<CompanyAutomationDto[]> {
  const db = (input.db ?? prisma) as unknown as AutomationDb;
  const rows = await db.companyAutomation.findMany({
    where: { companyId: input.companyId },
    orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
    include: {
      bindings: { orderBy: { projectId: "asc" } },
      occurrences: { orderBy: [{ scheduledFor: "desc" }, { id: "asc" }], take: 20 },
    },
  });
  return rows.map((row) => ({
    id: String(row.id),
    name: String(row.name),
    status: STATUS.has(String(row.status)) ? String(row.status) as CompanyAutomationDto["status"] : "paused",
    workflowVersion: String(row.workflowVersion),
    cron: String(row.cron),
    timezone: String(row.timezone),
    overlapPolicy: OVERLAP.has(String(row.overlapPolicy)) ? String(row.overlapPolicy) as CompanyAutomationDto["overlapPolicy"] : "skip",
    misfirePolicy: MISFIRE.has(String(row.misfirePolicy)) ? String(row.misfirePolicy) as CompanyAutomationDto["misfirePolicy"] : "skip",
    concurrency: Number(row.concurrency ?? 1),
    budget: String(row.budget ?? "未设置"),
    nextRunAt: row.nextRunAt ? new Date(row.nextRunAt).toISOString() : null,
    owner: String(row.ownerUserId),
    projects: (row.bindings ?? []).map((binding: Record<string, any>) => ({
      projectId: String(binding.projectId),
      projectName: String(binding.projectId),
      authorized: binding.authorized !== false,
      pool: binding.pool ? String(binding.pool) : null,
      lastResult: binding.lastResult ? String(binding.lastResult) : null,
    })),
    occurrences: (row.occurrences ?? []).map((occurrence: Record<string, any>) => ({
      id: String(occurrence.id),
      scheduledFor: new Date(occurrence.scheduledFor).toISOString(),
      status: OCCURRENCE.has(String(occurrence.status)) ? String(occurrence.status) as CompanyAutomationDto["occurrences"][number]["status"] : "pending",
      affectedProjects: Number(occurrence.affectedProjects ?? 0),
      failureSummary: occurrence.failureSummary ? String(occurrence.failureSummary) : null,
      runHref: occurrence.runId ? `/runs/${encodeURIComponent(String(occurrence.runId))}` : null,
    })),
  }));
}

export async function createCompanyAutomation(input: {
  companyId: string;
  name: string;
  workflowVersion: string;
  cron: string;
  timezone: string;
  overlapPolicy?: "skip" | "queue" | "cancel-previous";
  misfirePolicy?: "run-once" | "skip" | "catch-up";
  concurrency?: number;
  budget: string;
  ownerUserId: string;
  projectIds?: string[];
  db?: { companyAutomation: { create(args: unknown): Promise<Record<string, any>> } };
}): Promise<{ id: string }> {
  if (!input.name.trim()) throw Object.assign(new Error("Automation 名称必填"), { code: "automation_name_required" });
  if (!/^\S+\s+\S+\s+\S+\s+\S+\s+\S+$/u.test(input.cron)) throw Object.assign(new Error("Cron 必须是 5 段表达式"), { code: "automation_cron_invalid" });
  if (!input.timezone.trim()) throw Object.assign(new Error("时区必填"), { code: "automation_timezone_required" });
  const id = createHash("md5").update(`automation\0${input.companyId}\0${input.name}\0${Date.now()}`).digest("hex");
  const db = (input.db ?? prisma) as unknown as { companyAutomation: { create(args: unknown): Promise<Record<string, any>> } };
  await db.companyAutomation.create({
    data: {
      id, companyId: input.companyId, name: input.name, status: "active",
      workflowVersion: input.workflowVersion, cron: input.cron, timezone: input.timezone,
      overlapPolicy: input.overlapPolicy ?? "skip", misfirePolicy: input.misfirePolicy ?? "run-once",
      concurrency: Math.max(1, Math.min(20, input.concurrency ?? 1)), budget: input.budget.slice(0, 64),
      ownerUserId: input.ownerUserId,
      bindings: { create: (input.projectIds ?? []).map((projectId) => ({ id: createHash("md5").update(`${id}\0${projectId}`).digest("hex"), projectId, authorized: true })) },
    },
  });
  return { id };
}

export async function setCompanyAutomationStatus(input: {
  companyId: string;
  automationId: string;
  status: "active" | "paused";
  db?: {
    companyAutomation: { updateMany(args: unknown): Promise<{ count: number }> };
  };
}): Promise<void> {
  const db = (input.db ?? prisma) as unknown as { companyAutomation: { updateMany(args: unknown): Promise<{ count: number }> } };
  const result = await db.companyAutomation.updateMany({
    where: { id: input.automationId, companyId: input.companyId },
    data: { status: input.status },
  });
  if (result.count === 0) throw Object.assign(new Error("Automation 不存在"), { code: "automation_not_found" });
}

export async function retryAutomationOccurrence(input: {
  companyId: string;
  occurrenceId: string;
  db?: {
    automationOccurrence: { updateMany(args: unknown): Promise<{ count: number }> };
  };
}): Promise<void> {
  const db = (input.db ?? prisma) as unknown as { automationOccurrence: { updateMany(args: unknown): Promise<{ count: number }> } };
  const result = await db.automationOccurrence.updateMany({
    where: { id: input.occurrenceId, automation: { companyId: input.companyId }, status: { in: ["failed", "partially-failed"] } },
    data: { status: "pending", failureSummary: null },
  });
  if (result.count === 0) throw Object.assign(new Error("没有可重试的失败记录"), { code: "automation_occurrence_not_retryable" });
}
