"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useId, useRef, useState } from "react";
import styles from "./smart-team-manual-step.module.css";

export interface SmartTeamManualStepProps {
  projectId: string;
  runId: string;
  runRevision: number;
  step: { key: string; name: string; status: "queued" | "running"; round: number; attempt: number; outputKeys: readonly string[] };
  attachments: readonly { id: string; name: string }[];
  taskHref: string;
  pausing?: boolean;
}

type StepCommand = { stepKey: string; round: number; attempt: number } & (
  | { type: "start_step"; expectedRevision: number }
  | { type: "complete_step"; evidence: { key: string; artifactId: string }[] }
  | { type: "fail_step"; reason: string }
  | { type: "acknowledge_pause" }
);
type Submission = { fingerprint: string; body: string };
const refused = new Set([400, 401, 403, 404, 409, 413, 415, 422]);
const lostResponse = "操作结果未确认。请重试原操作；不会生成新的请求。";
const reasonLimit = 2000;

function newCommandId() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Render this card only for steps in the current viewer's server-resolved eligible list. */
export function SmartTeamManualStep(props: SmartTeamManualStepProps) {
  const { projectId, runId, step } = props;
  return <ManualStepCard key={JSON.stringify([projectId, runId, step.key, step.round, step.attempt, step.status])} {...props} />;
}

function ManualStepCard({ projectId, runId, runRevision, step, attachments, taskHref, pausing = false }: SmartTeamManualStepProps) {
  const router = useRouter();
  const id = useId();
  const lock = useRef(false);
  const previous = useRef<Submission | null>(null);
  const [pending, setPending] = useState<Submission | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<Record<string, string>>({});
  const [failureOpen, setFailureOpen] = useState(false);
  const [reason, setReason] = useState("");
  const running = step.status === "running";
  const token = { stepKey: step.key, round: step.round, attempt: step.attempt };
  const evidence = step.outputKeys.map((key) => ({ key, artifactId: Object.hasOwn(selected, key) ? selected[key]! : "" }));
  const hasAllEvidence = evidence.every(({ artifactId }) => attachments.some((attachment) => attachment.id === artifactId));
  const controlsLocked = busy || Boolean(pending) || confirmed;

  async function submit(command?: StepCommand) {
    if (lock.current || confirmed || (pending && command) || (!pending && !command)) return;
    lock.current = true;
    setBusy(true);
    setError("");
    let submission = pending;
    if (!submission) {
      const fingerprint = JSON.stringify(command);
      submission = previous.current?.fingerprint === fingerprint ? previous.current : { fingerprint, body: JSON.stringify({ ...command, commandId: newCommandId() }) };
      previous.current = submission;
    }
    try {
      const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/smart-team-runs/${encodeURIComponent(runId)}`, {
        method: "POST", headers: { "content-type": "application/json" }, body: submission.body,
      });
      const payload = await response.json() as { ok?: boolean; error?: unknown } | null;
      if (response.ok && payload?.ok === true) {
        setConfirmed(true);
        setPending(null);
        router.refresh();
      } else if (refused.has(response.status) && payload?.ok === false) {
        setPending(null);
        setError(typeof payload.error === "string" && payload.error.trim() ? payload.error : "操作未通过，请检查当前工序和证据。");
      } else {
        setPending(submission);
        setError(lostResponse);
      }
    } catch {
      setPending(submission);
      setError(lostResponse);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  return <section className={styles.card} aria-labelledby={`${id}-title`} aria-busy={busy} data-smart-team-manual-step="">
    <header className={styles.header}>
      <div><span className={styles.eyebrow}>人工工序</span><h3 id={`${id}-title`}>{step.name}</h3></div>
      <div className={styles.meta}><span>第 {step.round} 轮 · 第 {step.attempt} 次尝试</span>
        <span className={styles.status} data-tone={pausing ? "paused" : running ? "running" : "queued"}>{pausing ? "暂停中" : running ? "进行中" : "待开始"}</span>
      </div>
    </header>
    <div className={styles.content}>
      {pausing ? <p className={styles.hint}>{running ? "请先停止当前工作，再由本人确认。确认仅记录本次工序已停止。" : "流程正在暂停，当前不能领取工序。"}</p> : running ? <>
        {step.outputKeys.length > 0 ? <>
          <div className={styles.evidenceHeading}><b>工序交付物</b><Link className={styles.link} href={taskHref} prefetch={false}>前往任务页上传附件</Link></div>
          <p className={styles.hint}>{attachments.length ? "为每项交付物选择本任务已上传的附件。" : "本任务暂无可选附件。请到任务页上传后返回。"}</p>
          <div className={styles.fields}>{evidence.map(({ key, artifactId }, index) => <div key={key} className={styles.field}>
            <label htmlFor={`${id}-output-${index}`}><code>{key}</code></label>
            <select id={`${id}-output-${index}`} className={styles.control} value={attachments.some((attachment) => attachment.id === artifactId) ? artifactId : ""}
              disabled={controlsLocked || !attachments.length} onChange={(event) => setSelected((value) => ({ ...value, [key]: event.target.value }))}>
              <option value="">选择任务附件</option>
              {attachments.map((attachment) => <option key={attachment.id} value={attachment.id}>{attachment.name}</option>)}
            </select>
          </div>)}</div>
        </> : <p className={styles.hint}>本工序未要求提交附件。</p>}
        {failureOpen && <div className={styles.failureForm}>
          <label htmlFor={`${id}-reason`}>失败原因</label>
          <textarea id={`${id}-reason`} className={styles.control} rows={3} maxLength={reasonLimit} value={reason}
            onChange={(event) => setReason(event.target.value)} disabled={controlsLocked} placeholder="说明本次工序为什么没能完成" />
          <div className={styles.buttons}>
            <button type="button" className={styles.button} disabled={controlsLocked} onClick={() => setFailureOpen(false)}>取消</button>
            <button type="button" className={`${styles.button} ${styles.failureButton}`} disabled={controlsLocked || !reason.trim()}
              onClick={() => void submit({ type: "fail_step", ...token, reason: reason.trim() })}>提交失败记录</button>
          </div>
        </div>}
      </> : <p className={styles.hint}>开始后可记录本次执行结果，并按工序要求提交证据。</p>}
      {error && <div className={styles.error} role="alert">{error}</div>}
      {confirmed && <p className={styles.hint} role="status">操作已确认，正在更新工序状态。</p>}
      <div className={styles.buttons}>
        {pending && <button type="button" className={`${styles.button} ${styles.primary}`} disabled={busy} onClick={() => void submit()}>重试原操作</button>}
        {pausing ? running && <button type="button" className={`${styles.button} ${styles.primary}`} disabled={controlsLocked}
          onClick={() => void submit({ type: "acknowledge_pause", ...token })}>确认我已停止工作</button> : running ? <>
          {!failureOpen && <button type="button" className={styles.button} disabled={controlsLocked} onClick={() => setFailureOpen(true)}>报告失败</button>}
          <button type="button" className={`${styles.button} ${styles.primary}`} disabled={controlsLocked || !hasAllEvidence}
            onClick={() => void submit({ type: "complete_step", ...token, evidence })}>提交完成</button>
        </> : <button type="button" className={`${styles.button} ${styles.primary}`} disabled={controlsLocked}
          onClick={() => void submit({ type: "start_step", expectedRevision: runRevision, ...token })}>开始工序</button>}
      </div>
    </div>
  </section>;
}
