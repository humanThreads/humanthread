"use client";

import { useState } from "react";

import { DISPOSITION_LABEL, type RecoveryStateView } from "../../../lib/recovery/contracts";

export function RecoveryPanel({ state, projectId, canManage = false }: { state: RecoveryStateView; projectId?: string; canManage?: boolean }) {
  return (
    <div className="space-y-4">
      {canManage && projectId ? <RecoveryPolicyForm projectId={projectId} initial={state.policy} /> : null}
      {state.backend === "pending" ? <div role="status" className="dashboard-alert">RecoveryPolicy 后端尚未接入：只展示契约与空态，不提供强行自动恢复入口。</div> : null}

      <section className="dashboard-card p-4" aria-labelledby="recovery-policy-heading">
        <h2 id="recovery-policy-heading" className="text-base font-semibold">恢复策略</h2>
        {state.policy === null ? <p className="mt-1 text-sm text-[#5d6b83]">尚未配置恢复策略。</p> : (
          <>
            <p className="text-sm text-[#5d6b83]">冻结版本 {state.policy.version} · {state.policy.frozenAt}；发布后只影响新 Run。</p>
            <dl className="mt-2 grid gap-1 text-sm md:grid-cols-2">
              <div><dt className="text-[#5d6b83]">层级</dt><dd>{state.policy.levels.join(" / ")}</dd></div>
              <div><dt className="text-[#5d6b83]">允许返工路由</dt><dd>{state.policy.allowedReworkRoutes.join("、") || "无"}</dd></div>
              <div><dt className="text-[#5d6b83]">最大尝试</dt><dd>{state.policy.maxAttempts}</dd></div>
              <div><dt className="text-[#5d6b83]">费用/时长预算</dt><dd>{state.policy.maxCost} · {state.policy.maxDurationMinutes} 分钟</dd></div>
              <div><dt className="text-[#5d6b83]">人工介入</dt><dd>{state.policy.manualApprovalRequired ? "必须人工批准" : "自动恢复可执行"}</dd></div>
            </dl>
          </>
        )}
      </section>

      <section className="dashboard-card p-4" aria-labelledby="recovery-budget-heading">
        <h2 id="recovery-budget-heading" className="text-base font-semibold">预算上限</h2>
        <p className="mt-1 text-sm">尝试 {state.remaining.attempts} 次 · 费用 {state.remaining.cost} · 时长 {state.remaining.durationMinutes} 分钟</p>
        <p className="text-xs text-[#5d6b83]">实际剩余消耗尚未接入，本页不推算。</p>
        {state.sideEffectBlocked ? <p className="mt-2 text-sm text-[#b42318]">存在非幂等副作用节点：不可自动重试，必须人工处理。</p> : null}
      </section>

      <section className="dashboard-card p-4" aria-labelledby="recovery-decisions-heading">
        <h2 id="recovery-decisions-heading" className="text-base font-semibold">恢复决策时间线</h2>
        {state.decisions.length === 0 ? <p className="mt-1 text-sm text-[#5d6b83]">还没有恢复决策。</p> : (
          <ol className="mt-2 space-y-2">
            {state.decisions.map((decision) => (
              <li key={decision.id} className="border-t border-[#e6e9ef] pt-2 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <strong>{DISPOSITION_LABEL[decision.disposition]}</strong>
                  <span>{decision.level}</span>
                  <span>{decision.actor === "human" ? "人工" : "自动"}</span>
                  <span className="text-[#5d6b83]">{decision.at}</span>
                </div>
                <p>原因 {decision.reasonCode} · 下一步 {decision.nextStep}</p>
                {decision.evidence.length > 0 ? <p className="text-xs text-[#5d6b83]">证据：{decision.evidence.join("、")}</p> : null}
              </li>
            ))}
          </ol>
        )}
      </section>
    </div>
  );
}


function RecoveryPolicyForm({ projectId, initial }: { projectId: string; initial: RecoveryStateView["policy"] }) {
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const levels = initial?.levels ?? ["L1", "L2"];
  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setMessage(null);
    const data = new FormData(event.currentTarget);
    const selected = data.getAll("levels").map(String);
    const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/recovery`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        levels: selected,
        allowedReworkRoutes: String(data.get("routes") || "").split(",").map((item) => item.trim()).filter(Boolean),
        maxAttempts: Number(data.get("maxAttempts")),
        maxCost: String(data.get("maxCost") || ""),
        maxDurationMinutes: Number(data.get("maxDurationMinutes")),
        manualApprovalRequired: data.get("manualApprovalRequired") === "on",
      }),
    });
    const payload = await response.json().catch(() => ({}));
    setBusy(false);
    if (!response.ok || !payload.ok) {
      setMessage(`保存失败：${payload.errorCode ?? response.status}`);
      return;
    }
    setMessage("策略已冻结，只影响新 Run。");
    window.location.reload();
  };
  return (
    <form onSubmit={submit} className="dashboard-card space-y-3 p-4" aria-labelledby="recovery-form-heading">
      <h2 id="recovery-form-heading" className="text-base font-semibold">冻结恢复策略</h2>
      <fieldset className="flex flex-wrap gap-3">
        <legend className="text-sm text-[#5d6b83]">允许层级</legend>
        {["L0", "L1", "L2", "L3", "L4"].map((level) => <label key={level} className="text-sm"><input type="checkbox" name="levels" value={level} defaultChecked={levels.includes(level)} /> {level}</label>)}
      </fieldset>
      <label className="block text-sm">允许返工路由<input className="dashboard-input" name="routes" defaultValue={initial?.allowedReworkRoutes.join(", ") ?? ""} /></label>
      <div className="grid gap-3 md:grid-cols-3">
        <label className="text-sm">最大尝试<input className="dashboard-input" name="maxAttempts" type="number" min={1} max={10} defaultValue={initial?.maxAttempts ?? 2} /></label>
        <label className="text-sm">费用预算<input className="dashboard-input" name="maxCost" defaultValue={initial?.maxCost ?? ""} /></label>
        <label className="text-sm">时长（分钟）<input className="dashboard-input" name="maxDurationMinutes" type="number" min={1} defaultValue={initial?.maxDurationMinutes ?? 30} /></label>
      </div>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="manualApprovalRequired" defaultChecked={initial?.manualApprovalRequired ?? true} /> 高风险动作必须人工批准</label>
      <div className="flex items-center gap-3"><button type="submit" className="dashboard-primary-button" disabled={busy}>{busy ? "保存中…" : "冻结策略"}</button>{message ? <p role="status" className="text-sm">{message}</p> : null}</div>
    </form>
  );
}
