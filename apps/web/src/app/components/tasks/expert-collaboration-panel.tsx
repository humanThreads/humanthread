"use client";

import { MessageSquarePlus, Paperclip, Send, UserPlus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ChatMessage } from "@humanthread/orchestration-core";
import type { CollaborationCandidateView, ExpertCollaborationView } from "../../../lib/orchestration/expert-collaboration-view";

function connectionLabel(connection: ExpertCollaborationView["connections"]): string[] {
  return [
    connection.platform === "connected" ? "平台已连接" : "平台未连接",
    connection.gateway === "ready" ? "网关就绪" : "网关未配置",
    connection.worker === "ready" ? "Worker 就绪" : "Worker 未就绪",
  ];
}

function messageAuthor(authorUserId: string): string {
  return authorUserId.length === 32 ? "成员" : authorUserId;
}

export function ExpertCollaborationPanel({ view, taskId, canComment, taskVersion, onInvite, onRefresh, onVersionChange }: {
  view: ExpertCollaborationView;
  taskId: string;
  canComment: boolean;
  taskVersion?: number;
  onInvite?(candidate: CollaborationCandidateView): void;
  onRefresh?(): void;
  onVersionChange?(version: number): void;
}) {
  const [messages, setMessages] = useState<ChatMessage[]>(view.messages);
  const [draft, setDraft] = useState("");
  const [quotedMessageId, setQuotedMessageId] = useState<string | null>(null);
  const [attachmentIds, setAttachmentIds] = useState<string[]>([]);
  const [attachments, setAttachments] = useState<Array<{ id: string; name: string }>>([]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const readyCandidates = view.candidates.filter((candidate) => candidate.ready);

  useEffect(() => { setMessages(view.messages); }, [view.messages]);

  async function decide(request: ExpertCollaborationView["requests"][number], decision: "accepted" | "rework" | "needs_input", reason: string) {
    if (pending) return;
    setPending(true); setNotice(null);
    try {
      const response = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/expert-requests/${encodeURIComponent(request.id)}/decision`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision, reason, expectedRevision: request.revision }),
      });
      const payload = await response.json() as { ok?: boolean; error?: string };
      if (!response.ok || payload.ok !== true) throw new Error(payload.error ?? "专家请求决定失败");
      setNotice("专家请求已处理");
      onRefresh?.();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "专家请求决定失败");
    } finally { setPending(false); }
  }
  async function inviteFromMessage(message: ChatMessage, candidateVersionId: string) {
    const candidate = readyCandidates.find((item) => item.capabilityVersionId === candidateVersionId);
    if (!candidate || pending) return;
    setPending(true); setNotice(null);
    try {
      const response = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/expert-invitations`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          capabilityId: candidate.capabilityId,
          capabilityVersionId: candidate.capabilityVersionId,
          objective: message.body,
          clientCommandId: globalThis.crypto?.randomUUID?.() ?? `invite-${Date.now()}`,
        }),
      });
      const payload = await response.json() as { ok?: boolean; error?: string };
      if (!response.ok || payload.ok !== true) throw new Error(payload.error ?? "从消息邀请失败");
      setNotice("已从消息发起专家邀请");
      onRefresh?.();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "从消息邀请失败");
    } finally { setPending(false); }
  }

  async function uploadAttachment(file: File) {
    if (pending) return;
    setPending(true); setNotice(null);
    try {
      const form = new FormData();
      form.append("file", file);
      const response = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/attachments`, { method: "POST", body: form });
      const payload = await response.json() as { ok?: boolean; attachment?: { id?: string; originalName?: string; name?: string }; error?: string };
      const id = payload.attachment?.id;
      if (!response.ok || payload.ok !== true || !id) throw new Error(payload.error ?? "附件上传失败");
      setAttachmentIds((current) => [...current, id]);
      setAttachments((current) => [...current, { id, name: payload.attachment?.originalName ?? payload.attachment?.name ?? file.name }]);
      setNotice("附件已上传，发送消息时一并提交");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "附件上传失败");
    } finally { setPending(false); }
  }

  async function submitForReview() {
    if (pending || taskVersion === undefined) return;
    setPending(true); setNotice(null);
    try {
      const response = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/commands/submit_for_review`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ commandId: globalThis.crypto?.randomUUID?.() ?? `submit-${Date.now()}`, expectedVersion: taskVersion }),
      });
      const payload = await response.json() as { ok?: boolean; result?: { version?: number }; error?: string };
      if (!response.ok || payload.ok !== true || typeof payload.result?.version !== "number") throw new Error(payload.error ?? "送验收失败");
      setNotice("已送验收");
      onVersionChange?.(payload.result.version);
      onRefresh?.();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "送验收失败");
    } finally { setPending(false); }
  }

  async function send() {
    const body = draft.trim();
    if (!body || pending) return;
    setPending(true);
    setNotice(null);
    try {
      const clientMessageId = globalThis.crypto?.randomUUID?.() ?? `client-${Date.now()}`;
      const response = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          clientMessageId, body,
          ...(quotedMessageId ? { quotedMessageIds: [quotedMessageId] } : {}),
          ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
        }),
      });
      const payload = await response.json() as { ok?: boolean; result?: { messageId?: string; sequence?: number }; error?: string };
      if (!response.ok || payload.ok !== true || !payload.result?.messageId) throw new Error(payload.error ?? "消息发送失败");
      setMessages((current) => [...current, {
        id: payload.result!.messageId!, roomId: view.roomId, sequence: payload.result!.sequence ?? current.length + 1,
        clientMessageId, authorUserId: "current", body,
        quotedMessageIds: [], mentionedUserIds: [], attachmentIds: [], linkedRoomIds: [], createdAt: new Date().toISOString(),
      }]);
      setDraft("");
      setQuotedMessageId(null);
      setAttachmentIds([]);
      setAttachments([]);
      setNotice("消息已发送");
      onRefresh?.();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "消息发送失败");
    } finally {
      setPending(false);
    }
  }

  return <section aria-label="专家协作" data-expert-collaboration className="dashboard-detail-section">
    <header>
      <h2>专家协作</h2>
      <small>{view.task.title}</small>
    </header>
    <div className="dashboard-detail-chip-row" aria-label="协作连接状态">
      {connectionLabel(view.connections).map((label) => <span key={label}>{label}</span>)}
    </div>
    {view.blockers.length ? <div role="status" className="dashboard-detail-blocker">{view.blockers.join(" · ")}</div> : null}
    <div className="dashboard-detail-split">
      <div className="dashboard-detail-main-column">
        <section aria-label="协作消息列表">
          <header><strong>协作消息</strong><small>{view.unreadCount} 条未读</small></header>
          <div className="dashboard-detail-list">
            {messages.map((message) => <article key={message.id} className="has-icon dashboard-collaboration-comment">
              <MessageSquarePlus aria-hidden="true" />
              <span><strong>{messageAuthor(message.authorUserId)}</strong><p>{message.body}</p>
                {canComment ? <button type="button" aria-label={`引用消息 ${message.sequence}`} onClick={() => setQuotedMessageId(message.id)}>引用</button> : null}
                {canComment && readyCandidates.length > 0 ? <select aria-label="从此消息邀请专家" disabled={pending} defaultValue="" onChange={(event) => { if (event.target.value) void inviteFromMessage(message, event.target.value); }}>
                  <option value="">从此消息邀请专家…</option>
                  {readyCandidates.map((candidate) => <option key={candidate.capabilityVersionId} value={candidate.capabilityVersionId}>{candidate.name}</option>)}
                </select> : null}
              </span>
            </article>)}
            {messages.length === 0 ? <p className="dashboard-footnote">还没有协作消息。</p> : null}
          </div>
          {canComment ? <div className="dashboard-detail-compose">
            {quotedMessageId ? <p role="status">已引用消息；发送后将带入引用关系 <button type="button" onClick={() => setQuotedMessageId(null)}>取消引用</button></p> : null}
            {attachments.length > 0 ? <p role="status">待发送附件：{attachments.map((item) => item.name).join("、")}</p> : null}
            <input ref={fileInputRef} type="file" aria-label="上传附件" hidden onChange={(event) => { const file = event.target.files?.[0]; if (file) void uploadAttachment(file); event.target.value = ""; }} />
            <button type="button" aria-label="选择附件" disabled={pending} onClick={() => fileInputRef.current?.click()}><Paperclip size={14} />附件</button>
            <textarea aria-label="协作消息" value={draft} onChange={(event) => setDraft(event.target.value)} placeholder="补充材料、提出问题或引用产物" />
            <button type="button" aria-label="发送消息" disabled={pending || !draft.trim()} onClick={() => void send()} className="dashboard-primary-button"><Send size={14} />发送消息</button>
          </div> : null}
        </section>
        <section aria-label="专家请求">
          <header><strong>专家请求</strong><small>{view.requests.length} 项</small></header>
          <div className="dashboard-detail-list">{view.requests.map((request) => <article key={request.id} className="has-icon">
            <UserPlus aria-hidden="true" /><span><strong>请求：{request.capabilityName}</strong><small>{request.status}{request.latestAttempt ? ` · ${request.latestAttempt.status}` : ""}</small></span>
            {canComment ? <span className="dashboard-detail-chip-row">
              <button type="button" aria-label={`采纳 ${request.capabilityName}`} disabled={pending} onClick={() => void decide(request, "accepted", "负责人采纳")}>采纳</button>
              <button type="button" aria-label={`退回 ${request.capabilityName}`} disabled={pending} onClick={() => void decide(request, "rework", "请补充或修正后重新提交")}>退回</button>
              <button type="button" aria-label={`补材料 ${request.capabilityName}`} disabled={pending} onClick={() => void decide(request, "needs_input", "请补充材料")}>补材料</button>
            </span> : null}
          </article>)}</div>
        </section>
        <section aria-label="产物">
          <header><strong>产物</strong><small>{view.artifacts.length} 项</small></header>
          {canComment && taskVersion !== undefined ? <button type="button" aria-label="送验收" disabled={pending} onClick={() => void submitForReview()} className="dashboard-secondary-button">送验收</button> : null}
          <div className="dashboard-detail-chip-row">{view.artifacts.map((artifact) => <span key={`${artifact.id}:${artifact.version}`}>{artifact.name} · {artifact.version}</span>)}</div>
        </section>
      </div>
      <div className="dashboard-detail-side">
        <section aria-label="邀请专家">
          <header><strong>邀请专家</strong><small>{view.candidates.filter((candidate) => candidate.ready).length} 位就绪</small></header>
          <div className="dashboard-detail-list">{view.candidates.map((candidate) => <article key={candidate.capabilityVersionId}>
            <strong>{candidate.name}</strong>
            <button type="button" disabled={!candidate.ready} onClick={() => onInvite?.(candidate)} aria-label={`邀请 ${candidate.name}`}>邀请</button>
            {candidate.ready ? null : <small>{candidate.reason ?? "未就绪"}</small>}
          </article>)}</div>
        </section>
      </div>
    </div>
    {notice ? <div role="alert" className="dashboard-detail-message">{notice}</div> : null}
  </section>;
}
