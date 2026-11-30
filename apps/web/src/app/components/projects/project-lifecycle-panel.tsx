"use client";

import * as Dialog from "@radix-ui/react-dialog";
import { CheckCircle2, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { WorkbenchButton } from "../workbench-ui";

export type ProjectLifecycleStatus =
  | "draft"
  | "planned"
  | "active"
  | "paused"
  | "completed"
  | "cancelled"
  | "archived";

export interface ProjectLifecyclePanelApi {
  change(input: {
    command: "pause" | "resume" | "cancel" | "complete" | "archive";
    expectedVersion: number;
    force?: boolean;
    reason?: string;
  }): Promise<unknown>;
}

const TERMINAL_STATUSES = new Set<ProjectLifecycleStatus>(["completed", "archived", "cancelled"]);

/**
 * Closing a project is a lifecycle decision, not an edit, so it lives in the
 * settings page rather than in the roadmap editor. A project whose milestones
 * are still open can still be closed, but the closer has to say why: the reason
 * is recorded on the `project.completed` event.
 */
export function ProjectLifecyclePanel({
  projectId,
  status,
  version,
  canManage,
  openMilestoneCount,
  api: suppliedApi,
}: {
  projectId: string;
  status: ProjectLifecycleStatus;
  version: number;
  canManage: boolean;
  openMilestoneCount: number;
  api?: ProjectLifecyclePanelApi;
}) {
  const router = useRouter();
  const api = suppliedApi ?? createBrowserApi(projectId);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [completeOpen, setCompleteOpen] = useState(false);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [reason, setReason] = useState("");

  if (!canManage) return null;

  const canComplete = status !== "completed" && status !== "archived" && status !== "cancelled";
  const canArchive = status === "completed" || status === "cancelled";
  // 管理员要能直接改状态，而不是只有「完成/归档」两个出口。
  const canPause = status === "active";
  const canResume = status === "paused";
  const canCancel = status !== "cancelled" && status !== "archived";
  const forced = openMilestoneCount > 0;

  async function run(input: { command: "pause" | "resume" | "cancel" | "complete" | "archive"; force?: boolean; reason?: string }) {
    setPending(true);
    setError(null);
    try {
      await api.change({ ...input, expectedVersion: version });
      setCompleteOpen(false);
      setCancelOpen(false);
      setReason("");
      router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "项目生命周期操作失败");
    } finally {
      setPending(false);
    }
  }

  return <section aria-label="项目生命周期" className="grid gap-2">
    <p className="dashboard-detail-lead">
      {status === "archived"
        ? "项目已归档，只读保留历史。归档不会删除任务、文档与证据。"
        : status === "completed"
          ? "项目已完成。归档后将从常规列表中隐藏，历史与证据仍可追溯。"
          : status === "cancelled"
            ? "项目已取消。可以归档以从常规列表中隐藏。"
            : "管理员可以直接暂停、恢复、取消或完成项目。完成与取消都会把它标记为终态并停止常规推进，之后仍可归档；所有操作都会记录项目事件。"}
    </p>
    {forced && canComplete ? (
      <label className="dashboard-detail-field dashboard-lifecycle__reason">
        <small>强制完成原因（仍有 {openMilestoneCount} 个里程碑未完成）</small>
        <textarea
          aria-label="强制完成原因"
          value={reason}
          onChange={(event) => setReason(event.currentTarget.value)}
          placeholder="说明为什么在里程碑未完成时结束项目，原因会记录在项目事件里"
        />
      </label>
    ) : null}
    {error ? <p role="alert" className="break-words text-xs font-medium text-[#cf222e]">{error}</p> : null}
    <div className="dashboard-decision-actions">
      {canPause ? <button type="button" className="dashboard-secondary-button" disabled={pending} onClick={() => void run({ command: "pause" })}>暂停项目</button> : null}
      {canResume ? <button type="button" className="dashboard-secondary-button" disabled={pending} onClick={() => void run({ command: "resume" })}>恢复项目</button> : null}
      {canComplete ? <button type="button" className="dashboard-primary-button" disabled={pending} onClick={() => setCompleteOpen(true)}>完成项目</button> : null}
      {canCancel ? <button type="button" className="dashboard-secondary-button" disabled={pending} onClick={() => setCancelOpen(true)}>取消项目</button> : null}
      {canArchive ? <button type="button" className="dashboard-secondary-button" disabled={pending} onClick={() => void run({ command: "archive" })}>归档项目</button> : null}
      {!canComplete && !canArchive && !canPause && !canResume && !canCancel ? <span className="dashboard-footnote">当前状态没有可执行的生命周期操作。</span> : null}
    </div>

    <Dialog.Root open={completeOpen} onOpenChange={(next) => { if (!pending) setCompleteOpen(next); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-[#17233a]/45" />
        <Dialog.Content className="fixed inset-x-4 top-1/2 z-50 max-h-[calc(100vh-32px)] -translate-y-1/2 overflow-y-auto rounded-lg border border-[#ccd5e1] bg-white shadow-[0_24px_60px_rgba(31,35,40,0.24)] outline-none sm:left-1/2 sm:w-[min(92vw,520px)] sm:-translate-x-1/2">
          <div className="flex items-start gap-3 border-b border-[#dde4ee] px-5 py-4">
            <div className="grid h-9 w-9 shrink-0 place-items-center rounded-md bg-[#dafbe1] text-[#1f883d]"><CheckCircle2 size={18} aria-hidden="true" /></div>
            <div className="min-w-0 flex-1">
              <Dialog.Title className="text-base font-semibold text-[#17233a]">完成项目</Dialog.Title>
              <Dialog.Description className="mt-1 text-sm leading-5 text-[#5d6b83]">
                {forced
                  ? `仍有 ${openMilestoneCount} 个里程碑未完成，请说明强制完成的原因。`
                  : "完成后项目进入终态，不再参与常规推进。"}
              </Dialog.Description>
            </div>
            <Dialog.Close disabled={pending} className="grid h-8 w-8 place-items-center rounded-md text-[#5d6b83] hover:bg-[#f2f5fa] disabled:opacity-50" aria-label="关闭完成项目对话框"><X size={17} aria-hidden="true" /></Dialog.Close>
          </div>
          <div className="grid gap-4 px-5 py-5">
            {forced ? <p className="text-sm leading-6 text-[#5d6b83]">请在项目设置中填写强制完成原因，提交后会记录在项目事件里。</p> : null}
            {error ? <p role="alert" className="break-words text-xs font-medium text-[#cf222e]">{error}</p> : null}
            <div className="flex justify-end gap-2">
              <WorkbenchButton type="button" disabled={pending} onClick={() => setCompleteOpen(false)} size="small">取消</WorkbenchButton>
              <WorkbenchButton
                type="button"
                disabled={pending || (forced && reason.trim().length === 0)}
                onClick={() => void run({
                  command: "complete",
                  ...(forced ? { force: true, reason: reason.trim() } : {}),
                })}
                size="small"
                variant="primary"
              >{pending ? "提交中…" : "确认完成"}</WorkbenchButton>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>

    <Dialog.Root open={cancelOpen} onOpenChange={(next) => { if (!pending) setCancelOpen(next); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-[#17233a]/45" />
        <Dialog.Content className="fixed inset-x-4 top-1/2 z-50 max-h-[calc(100vh-32px)] -translate-y-1/2 overflow-y-auto rounded-lg border border-[#ccd5e1] bg-white shadow-[0_24px_60px_rgba(31,35,40,0.24)] outline-none sm:left-1/2 sm:w-[min(92vw,520px)] sm:-translate-x-1/2">
          <div className="flex items-start gap-3 border-b border-[#dde4ee] px-5 py-4">
            <div className="min-w-0 flex-1">
              <Dialog.Title className="text-base font-semibold text-[#17233a]">取消项目</Dialog.Title>
              <Dialog.Description className="mt-1 text-sm leading-5 text-[#5d6b83]">
                取消后项目进入终态，不再参与常规推进；任务、文档与证据都会保留，之后仍可归档。
              </Dialog.Description>
            </div>
            <Dialog.Close disabled={pending} className="grid h-8 w-8 place-items-center rounded-md text-[#5d6b83] hover:bg-[#f2f5fa] disabled:opacity-50" aria-label="关闭取消项目对话框"><X size={17} aria-hidden="true" /></Dialog.Close>
          </div>
          <div className="grid gap-4 px-5 py-5">
            {error ? <p role="alert" className="break-words text-xs font-medium text-[#cf222e]">{error}</p> : null}
            <div className="flex justify-end gap-2">
              <WorkbenchButton type="button" disabled={pending} onClick={() => setCancelOpen(false)} size="small">保留项目</WorkbenchButton>
              <WorkbenchButton type="button" disabled={pending} onClick={() => void run({ command: "cancel" })} size="small" variant="primary">{pending ? "提交中…" : "确认取消"}</WorkbenchButton>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  </section>;
}

function createBrowserApi(projectId: string): ProjectLifecyclePanelApi {
  return {
    async change(input) {
      const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/lifecycle`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          command: input.command,
          commandId: `project-lifecycle:${projectId}:${input.command}:${Date.now()}`,
          expectedVersion: input.expectedVersion,
          ...(input.force === undefined ? {} : { force: input.force }),
          ...(input.reason === undefined ? {} : { reason: input.reason }),
        }),
      });
      const body = await response.json() as { ok?: boolean; error?: string };
      if (!response.ok || !body.ok) throw new Error(body.error ?? "项目生命周期操作失败");
      return body;
    },
  };
}
