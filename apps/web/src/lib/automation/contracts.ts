/** 公司 Automation 前端契约 v1；后端 HT100104 接入前只用于 UI 与测试。 */
export type AutomationStatus = "active" | "paused" | "degraded";
export type OccurrenceStatus = "pending" | "running" | "completed" | "failed" | "partially-failed" | "skipped";
export type OverlapPolicy = "skip" | "queue" | "cancel-previous";
export type MisfirePolicy = "run-once" | "skip" | "catch-up";

export interface AutomationProjectBinding {
  projectId: string;
  projectName: string;
  authorized: boolean;
  pool: string | null;
  lastResult: string | null;
}

export interface AutomationOccurrenceView {
  id: string;
  scheduledFor: string;
  status: OccurrenceStatus;
  affectedProjects: number;
  failureSummary: string | null;
  runHref: string | null;
}

export interface AutomationView {
  id: string;
  name: string;
  status: AutomationStatus;
  workflowVersion: string;
  cron: string;
  timezone: string;
  overlapPolicy: OverlapPolicy;
  misfirePolicy: MisfirePolicy;
  concurrency: number;
  budget: string;
  nextRunAt: string | null;
  owner: string;
  projects: AutomationProjectBinding[];
  occurrences: AutomationOccurrenceView[];
}

export const AUTOMATION_STATUS_LABEL: Record<AutomationStatus, string> = {
  active: "运行中",
  paused: "已暂停",
  degraded: "降级",
};

export const OCCURRENCE_STATUS_LABEL: Record<OccurrenceStatus, string> = {
  pending: "等待",
  running: "执行中",
  completed: "完成",
  failed: "失败",
  "partially-failed": "部分失败",
  skipped: "已跳过",
};
