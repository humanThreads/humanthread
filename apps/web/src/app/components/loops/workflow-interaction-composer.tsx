"use client";

import type { WorkflowInteractionField, WorkflowInteractionMessageInput, WorkflowInteractionView } from "@humanthread/shared";
import { Send } from "lucide-react";
import { useRef, useState } from "react";

export function WorkflowInteractionComposer({
  interaction,
  fields = [],
  enabled = true,
  onSubmit,
}: {
  interaction: WorkflowInteractionView | Record<string, unknown>;
  fields?: WorkflowInteractionField[];
  enabled?: boolean;
  onSubmit: (message: WorkflowInteractionMessageInput) => Promise<void> | void;
}) {
  const [body, setBody] = useState("");
  const [answers, setAnswers] = useState<Record<string, string[]>>({});
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const submission = useRef<{ signature: string; id: string } | null>(null);
  const pageInteraction = interaction.kind === "tui_page_interaction";
  const policy = interaction.policySnapshot as Record<string, unknown> | undefined;
  const pending = submitted || (pageInteraction && policy?.submissionStatus === "pending_delivery");
  const terminal = interaction.status !== "open";
  const requiredFieldsComplete = fields.every((field) => !field.required || (answers[field.key]?.length ?? 0) > 0);
  const canSend = enabled && !terminal && !pending && requiredFieldsComplete && (body.trim().length > 0 || Object.values(answers).some((value) => value.length > 0));
  async function submit() {
    if (!canSend || sending) return;
    setSending(true);
    setError(null);
    try {
      if (pageInteraction) {
        const signature = JSON.stringify({ body, answers });
        if (submission.current?.signature !== signature) submission.current = { signature, id: crypto.randomUUID().replaceAll("-", "") };
        const response = await fetch(`/api/loop-interactions/${encodeURIComponent(String(interaction.id))}/submissions`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ submissionId: submission.current.id, body, answers }),
        });
        const result = await response.json() as { ok?: boolean; errorCode?: string };
        if (!response.ok || result.ok !== true) {
          if (result.errorCode === "interaction_submission_pending") { setSubmitted(true); return; }
          throw new Error(response.status === 401 ? "登录已失效，请重新登录后提交。" : "提交失败，请重试。");
        }
        setSubmitted(true);
      } else {
        await onSubmit({ body, answers, attachmentIds: [], mentionedUserIds: [] });
      }
      setBody("");
      setAnswers({});
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "发送失败，请重试。");
    } finally { setSending(false); }
  }
  if (terminal) return null;
  return (
    <section aria-label="需求沟通输入" className="border-t border-[#ccd5e1] bg-white px-4 py-3">
      {fields.length > 0 ? <div className="grid gap-3 sm:grid-cols-2">{fields.map((field) => <InteractionField key={field.key} field={field} value={answers[field.key] ?? []} onChange={(value) => setAnswers((current) => ({ ...current, [field.key]: value }))} disabled={terminal || !enabled || pending} />)}</div> : null}
      <textarea aria-label="输入回复" value={body} onChange={(event) => setBody(event.currentTarget.value)} disabled={terminal || !enabled || pending} placeholder={terminal ? "交互已结束" : "输入回复"} className="mt-3 min-h-20 w-full resize-y rounded-md border border-[#ccd5e1] px-3 py-2 text-sm text-[#17233a] outline-none focus:border-[#0969da] disabled:bg-[#f2f5fa]" />
      {error ? <p role="alert" className="mt-2 text-sm text-[#cf222e]">{error}</p> : null}
      {pending ? <p role="status" className="mt-2 text-sm text-[#1f883d]">已提交，等待 Worker 接收；接收后流程将继续。</p> : null}
      <div className="mt-2 flex justify-end"><button type="button" onClick={() => void submit()} disabled={!canSend || sending} className="inline-flex items-center gap-2 rounded-md bg-[#1f883d] px-3 py-2 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50"><Send aria-hidden="true" className="h-4 w-4" />{sending ? "发送中" : "发送消息"}</button></div>
    </section>
  );
}

function InteractionField({ field, value, onChange, disabled }: { field: WorkflowInteractionField; value: string[]; onChange: (value: string[]) => void; disabled: boolean }) {
  if (field.control === "text") return <label className="text-xs font-medium text-[#5d6b83]">{field.label}<input value={value[0] ?? ""} required={field.required} disabled={disabled} onChange={(event) => onChange(event.currentTarget.value ? [event.currentTarget.value] : [])} className="mt-1 w-full rounded-md border border-[#ccd5e1] px-2 py-2 text-sm font-normal text-[#17233a]" /></label>;
  if (field.control === "single_select") return <label className="text-xs font-medium text-[#5d6b83]">{field.label}<select value={value[0] ?? ""} required={field.required} disabled={disabled} onChange={(event) => onChange(event.currentTarget.value ? [event.currentTarget.value] : [])} className="mt-1 w-full rounded-md border border-[#ccd5e1] bg-white px-2 py-2 text-sm font-normal text-[#17233a]"><option value="">请选择</option>{field.options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select></label>;
  return <fieldset disabled={disabled} className="text-xs font-medium text-[#5d6b83]"><legend>{field.label}</legend><div className="mt-1 flex flex-wrap gap-2">{field.options.map((option) => <label key={option.value} className="inline-flex items-center gap-1 font-normal text-[#17233a]"><input type="checkbox" checked={value.includes(option.value)} onChange={(event) => onChange(event.currentTarget.checked ? [...value, option.value] : value.filter((item) => item !== option.value))} />{option.label}</label>)}</div></fieldset>;
}
