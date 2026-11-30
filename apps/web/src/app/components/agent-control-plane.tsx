"use client";

import Link from "next/link";
import { Boxes, Clock3, ShieldCheck } from "lucide-react";
import { useState } from "react";
import { AgentProfileManager, type AgentProfileManagerItem } from "./agent-profile-manager";
import { ApprovalDecisionDialog, type ApprovalDecisionItem } from "./approval-decision-dialog";

export function AgentControlPlane({ profiles, workers, workerPools = [], approvals, canManageProfiles = false, selectedSpaceId = null }: {
  profiles: AgentProfileManagerItem[];
  workers: Array<{ id: string; name: string; runtimeType: string; agentVersion: string | null; status: string; activeRunCount: number; maxConcurrentRuns: number; lastHeartbeatAt: Date | null }>;
  workerPools?: Array<{
    id: string;
    displayName: string;
    health: string;
    currentRuns: number;
    capacity: number;
    runtime?: "docker" | "kubernetes";
    taskGroupName?: string | null;
    aliveInstanceCount?: number;
    instances: Array<{ instanceId: string; health: string }>;
  }>;
  approvals: Array<ApprovalDecisionItem & { status: string; createdAt: Date }>;
  canManageProfiles?: boolean;
  selectedSpaceId?: string | null;
}) {
  const [visibleApprovals, setVisibleApprovals] = useState(approvals);
  // The reviewed workspace opens on the first pending approval instead of an
  // empty detail pane.
  const [selectedApproval, setSelectedApproval] = useState<(typeof approvals)[number] | null>(
    approvals.find((approval) => approval.status === "pending") ?? approvals[0] ?? null,
  );
  const [status, setStatus] = useState<string | null>(null);
  const approvalTitle = (approval: ApprovalDecisionItem) => approval.taskShortId && approval.taskTitle
    ? `${approval.taskShortId} · ${approval.taskTitle}`
    : approval.taskShortId ?? approval.taskTitle ?? approval.type;
  const approvalContext = (approval: ApprovalDecisionItem) => [approval.projectName, approval.loopLabel, approval.nodeLabel]
    .filter(Boolean)
    .join(" · ");
  const [tab, setTab] = useState<"profiles">("profiles");
  const activeProfiles = profiles.filter((profile) => profile.status === "active").length;

  return <div className="dashboard-agents-center">
    <div className="dashboard-tabs" role="tablist" aria-label="Agent 中心视图">
      <button type="button" role="tab" aria-selected={tab === "profiles"} className={tab === "profiles" ? "is-active" : undefined} onClick={() => setTab("profiles")} aria-label="执行配置">
        执行配置<em>{profiles.length}</em>
      </button>
      <Link className="dashboard-tab-link" href="/live-sessions">在线会话</Link>
    </div>
    <div className="dashboard-tab-panels">
      <section className="dashboard-tab-panel is-active" role="tabpanel" aria-label="执行配置" hidden={tab !== "profiles"}>
        <div className="dashboard-agents-profiles">
          <div>
            <AgentProfileManager canManage={canManageProfiles} initialProfiles={profiles} spaceId={selectedSpaceId} />
            <section className="dashboard-view-panel" aria-label="执行端资源">
              <header>
                <div>
                  <h2>执行端资源</h2>
                  <small>Worker 与 Linux Worker Pool</small>
                </div>
                <span className="dashboard-status dashboard-status--positive">{activeProfiles} 个 Profile 启用</span>
              </header>
              <strong className="dashboard-section-label">Workers</strong>
              {workers.length === 0 ? <p className="dashboard-task-empty">当前 Space 还没有注册 Worker。</p> : (
                <div className="dashboard-table">
                  <div className="dashboard-table-head" style={{ gridTemplateColumns: "minmax(200px,1.4fr) 130px 90px 100px 90px" }}>
                    <span>Worker</span><span>运行时</span><span>版本</span><span>容量</span><span>状态</span>
                  </div>
                  {workers.map((worker) => (
                    <div key={worker.id} className="dashboard-table-row" style={{ gridTemplateColumns: "minmax(200px,1.4fr) 130px 90px 100px 90px" }}>
                      <strong>{worker.name}</strong>
                      <span>{worker.runtimeType}</span>
                      <span>{worker.agentVersion ?? "版本未知"}</span>
                      <span>{worker.activeRunCount} / {worker.maxConcurrentRuns}</span>
                      <span className={worker.status === "offline" ? "dashboard-status dashboard-status--red" : "dashboard-status dashboard-status--positive"}>
                        {worker.status === "offline" ? "离线" : worker.status === "online" ? "在线" : worker.status}
                      </span>
                    </div>
                  ))}
                </div>
              )}
              <strong className="dashboard-section-label">Linux Worker Pool</strong>
              {workerPools.length === 0 ? <p className="dashboard-task-empty">当前 Space 尚无 Linux Worker Pool。</p> : (
                <div className="dashboard-compact-list">
                  {workerPools.map((pool) => (
                    <div key={pool.id}>
                      <Boxes aria-hidden="true" />
                      <span>
                        <strong>{pool.displayName}</strong>
                        <small>
                          {pool.runtime === "kubernetes"
                            ? `Kubernetes 任务组 ${pool.taskGroupName ?? pool.displayName} · 存活实例 ${pool.aliveInstanceCount ?? 0}`
                            : `实例 ${pool.instances.length}`}
                        </small>
                      </span>
                      <em>运行 {pool.currentRuns} / {pool.capacity}</em>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>
        </div>
      </section>

    </div>
    {status ? <p className="dashboard-toast" role="status">{status}</p> : null}
    {selectedApproval ? <ApprovalDecisionDialog key={selectedApproval.id} open approval={selectedApproval} onClose={() => setSelectedApproval(null)} onDecided={({ approvalId, decision }) => { setVisibleApprovals((items) => items.filter((item) => item.id !== approvalId)); setStatus(decision === "approved" ? "操作已批准" : decision === "changes_requested" ? "已退回修改" : "操作已驳回"); }} /> : null}
  </div>;
}
