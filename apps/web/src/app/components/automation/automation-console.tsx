"use client";

import { useMemo, useState } from "react";

import {
  AUTOMATION_STATUS_LABEL,
  OCCURRENCE_STATUS_LABEL,
  type AutomationView,
} from "../../../lib/automation/contracts";

export function AutomationConsole({ backend, automations, canManage, companyId }: {
  backend: "connected" | "pending";
  automations: AutomationView[];
  canManage: boolean;
  companyId?: string;
}) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<AutomationView | null>(null);
  const filtered = useMemo(() => automations.filter((item) => (
    !query.trim() || `${item.name} ${item.workflowVersion}`.toLowerCase().includes(query.trim().toLowerCase())
  )), [automations, query]);

  return (
    <div className="space-y-4">
      {backend === "pending" ? <div role="status" className="dashboard-alert">Automation 后端尚未接入：本页展示 UI 契约与空态，不把定时执行显示成开发 Task。</div> : null}
      <div className="flex flex-wrap items-center gap-2">
        <label className="text-sm"><span className="sr-only">搜索 Automation</span><input className="dashboard-input" placeholder="搜索名称或工作流版本" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
        <span className="text-sm text-[#5d6b83]">{filtered.length} 个 Automation</span>
        {canManage ? <button type="button" className="dashboard-primary-button ml-auto" disabled={backend === "pending"}>新建 Automation</button> : null}
      </div>

      {filtered.length === 0 ? <div className="dashboard-empty"><strong>还没有 Automation</strong><p>创建后可绑定 0..N 个项目，并查看 Occurrence/Job 历史。</p></div> : (
        <ul className="space-y-3">
          {filtered.map((item) => (
            <li key={item.id} className="dashboard-card p-4">
              <button type="button" className="w-full text-left" onClick={() => setSelected(item)}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <strong>{item.name}</strong>
                  <span className="dashboard-pill">{AUTOMATION_STATUS_LABEL[item.status]}</span>
                </div>
                <p className="mt-1 text-sm text-[#5d6b83]">{item.cron} · {item.timezone} · {item.projects.length} 个项目 · 下次 {item.nextRunAt ?? "未排期"}</p>
                <p className="text-xs text-[#5d6b83]">工作流 {item.workflowVersion} · 负责人 {item.owner}</p>
              </button>
            </li>
          ))}
        </ul>
      )}

      {selected ? (
        <section className="dashboard-card p-4" aria-label="Automation 详情">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-base font-semibold">{selected.name}</h2>
            <div className="flex gap-2">
              {canManage && companyId && selected.status !== "paused" ? <button type="button" className="dashboard-secondary-button" onClick={async () => {
                const response = await fetch(`/api/companies/${encodeURIComponent(companyId)}/automations/${selected.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "pause" }) });
                if (response.ok) window.location.reload();
              }}>暂停</button> : null}
              {canManage && companyId && selected.status === "paused" ? <button type="button" className="dashboard-secondary-button" onClick={async () => {
                const response = await fetch(`/api/companies/${encodeURIComponent(companyId)}/automations/${selected.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "resume" }) });
                if (response.ok) window.location.reload();
              }}>恢复</button> : null}
              <button type="button" className="dashboard-secondary-button" onClick={() => setSelected(null)}>关闭</button>
            </div>
          </div>
          <dl className="mt-2 grid gap-1 text-sm md:grid-cols-2">
            <div><dt className="text-[#5d6b83]">Cron</dt><dd>{selected.cron}</dd></div>
            <div><dt className="text-[#5d6b83]">时区</dt><dd>{selected.timezone}</dd></div>
            <div><dt className="text-[#5d6b83]">重叠策略</dt><dd>{selected.overlapPolicy}</dd></div>
            <div><dt className="text-[#5d6b83]">漏跑策略</dt><dd>{selected.misfirePolicy}</dd></div>
            <div><dt className="text-[#5d6b83]">并发</dt><dd>{selected.concurrency}</dd></div>
            <div><dt className="text-[#5d6b83]">预算</dt><dd>{selected.budget}</dd></div>
          </dl>
          <h3 className="mt-4 text-sm font-semibold">项目绑定</h3>
          {selected.projects.length === 0 ? <p className="text-sm text-[#5d6b83]">公司级资源，不读取项目数据。</p> : (
            <ul className="text-sm">{selected.projects.map((project) => <li key={project.projectId}>{project.projectName} · {project.authorized ? "已授权" : "授权已撤销"} · {project.pool ?? "未绑定 Pool"}</li>)}</ul>
          )}
          <h3 className="mt-4 text-sm font-semibold">执行历史</h3>
          {selected.occurrences.length === 0 ? <p className="text-sm text-[#5d6b83]">还没有执行记录。</p> : (
            <ul className="text-sm">{selected.occurrences.map((occurrence) => <li key={occurrence.id} className="flex flex-wrap items-center gap-2">{occurrence.scheduledFor} · {OCCURRENCE_STATUS_LABEL[occurrence.status]} · {occurrence.affectedProjects} 个项目{occurrence.failureSummary ? ` · ${occurrence.failureSummary}` : ""}{canManage && companyId && (occurrence.status === "failed" || occurrence.status === "partially-failed") ? <button type="button" className="dashboard-secondary-button" onClick={async () => {
                const response = await fetch(`/api/companies/${encodeURIComponent(companyId)}/automations/${selected.id}/occurrences/${occurrence.id}/retry`, { method: "POST" });
                if (response.ok) window.location.reload();
              }}>重试</button> : null}</li>)}</ul>
          )}
        </section>
      ) : null}
    </div>
  );
}
