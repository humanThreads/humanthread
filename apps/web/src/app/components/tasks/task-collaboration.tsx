"use client";

import { AlertTriangle, BellPlus, MessageSquarePlus, UserPlus } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { DocumentMarkdownRenderer } from "../document-markdown-renderer";
import { ExpertCollaborationPanel } from "./expert-collaboration-panel";
import type { CollaborationCandidateView, ExpertCollaborationView } from "../../../lib/orchestration/expert-collaboration-view";
import { createTaskCommandId } from "../../../lib/tasks/task-command-id";
import { useTaskDetailCollection } from "./use-task-detail-collection";
import type { TaskDetailCollections, TaskCollectionPageInfo } from "../../../lib/tasks/task-detail-pagination";

type CommentItem = { id: string; contentMarkdown: string; createdAt: Date | string; updatedAt: Date | string; author: { id: string; name: string; avatarUrl: string | null } };
type ActivityItem = { id: string; type: string; actorType: string; message: string; payload: unknown; createdAt: Date | string };

export function TaskCollaboration({ taskId, version, canComment, canEdit, canManageMembers, canChangeStatus, comments: initialComments, activities: initialActivities, collections, includeArchived, members, availableMembers, blocker, assignedLabels, availableLabels, reminders: initialReminders, reminderPage, onVersionChange, evidence, expertCollaboration, onInviteCandidate }: {
  taskId: string; version: number; canComment: boolean; canEdit: boolean; canManageMembers: boolean; canChangeStatus: boolean;
  comments: CommentItem[]; activities: ActivityItem[]; members: Array<{ userId: string; role: string; user?: { id: string; name: string; avatarUrl: string | null } }>;
  availableMembers: Array<{ id: string; name: string }>; blocker: { id: string; reason: string } | null;
  assignedLabels: Array<{ id: string; name: string; color: string }>; availableLabels: Array<{ id: string; name: string; color: string }>;
  reminders: Array<{ id: string; remindAt: Date | string; channel: string; status: string }>; onVersionChange(version: number): void;
  evidence?: ReactNode;
  expertCollaboration?: ExpertCollaborationView | undefined;
  onInviteCandidate?(candidate: CollaborationCandidateView): void;
  reminderPage?: TaskCollectionPageInfo | undefined;
  collections?: Pick<TaskDetailCollections, "comments" | "activities"> | undefined; includeArchived?: boolean | undefined;
}) {
  const lifetime = useMemo(() => ({ taskId, initialComments, initialActivities, collections, initialReminders, reminderPage }), [taskId, initialComments, initialActivities, collections, initialReminders, reminderPage]);
  const mountedProjection = useRef<unknown>(null);
  const [currentVersion, setCurrentVersion] = useState(version);
  const [legacyComments, setComments] = useState(initialComments);
  const commentPage = useTaskDetailCollection({ taskId, collection: "comments", initialItems: initialComments, initialPage: collections?.comments, includeArchived, generation: lifetime });
  const activityPage = useTaskDetailCollection({ taskId, collection: "activities", initialItems: initialActivities, initialPage: collections?.activities, includeArchived, generation: lifetime });
  const reminderCollection = useTaskDetailCollection({ taskId, collection: "reminders", initialItems: initialReminders, initialPage: reminderPage, includeArchived, generation: lifetime });
  const reminders = reminderCollection.items;
  const comments = collections ? commentPage.items : legacyComments;
  const activities = activityPage.items;
  const [comment, setComment] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  useEffect(() => {
    mountedProjection.current = lifetime;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPending(false); setMessage(null);
    return () => { mountedProjection.current = null; };
  }, [lifetime]);
  useEffect(() => {
    // Version echoes from our parent must not invalidate a successful mutation's
    // pending collection refresh; server projection identity is separate.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setCurrentVersion(version);
  }, [version]);
  function advance(next: number) { setCurrentVersion(next); onVersionChange(next); }
  async function request(path: string, method: string, payload: Record<string, unknown>) {
    setPending(true); setMessage(null);
    try {
      const response = await fetch(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify({ commandId: createTaskCommandId(), expectedVersion: currentVersion, ...payload }) });
      const body = await response.json() as { ok: boolean; result?: { version: number }; error?: string };
      if (!response.ok || !body.ok || !body.result) throw new Error(body.error ?? "任务协作操作失败");
      if (mountedProjection.current !== lifetime) return null;
      advance(body.result.version); return body.result;
    } catch (error) { if (mountedProjection.current === lifetime) setMessage(error instanceof Error ? error.message : "任务协作操作失败"); return null; }
    finally { if (mountedProjection.current === lifetime) setPending(false); }
  }
  async function addReminder(remindAt: string) {
    const result = await request(`/api/tasks/${encodeURIComponent(taskId)}/reminders`, "POST", { remindAt });
    if (result && mountedProjection.current === lifetime && reminderPage) {
      setMessage("提醒已创建。列表已刷新至首屏，新提醒可能在后续页中。");
      await Promise.all([reminderCollection.refresh(), activityPage.refresh()]);
    }
  }
  async function addComment() {
    const contentMarkdown = comment.trim(); if (!contentMarkdown) return;
    const result = await request(`/api/tasks/${encodeURIComponent(taskId)}/comments`, "POST", { contentMarkdown });
    if (result && mountedProjection.current === lifetime) {
      setComment("");
      if (collections) {
        setMessage("评论已发表。列表已刷新至首屏；评论按时间排列，新评论可能在后续页中。");
        await Promise.all([commentPage.refresh(), activityPage.refresh()]);
      }
      else setComments((current) => [...current, { id: `local:${Date.now()}`, contentMarkdown, createdAt: new Date(), updatedAt: new Date(), author: { id: "current", name: "我", avatarUrl: null } }]);
    }
  }
  return <div className="dashboard-detail-split" aria-label="任务协作">
    {expertCollaboration ? <ExpertCollaborationPanel view={expertCollaboration} taskId={taskId} canComment={canComment} taskVersion={currentVersion} onVersionChange={advance} {...(onInviteCandidate ? { onInvite: onInviteCandidate } : {})} /> : null}
    <div className="dashboard-detail-main-column">
    <section className="dashboard-detail-section dashboard-detail-section--main">
      <header><strong>评论</strong><small>{commentPage.pageInfo ? `已加载 ${comments.length} / 共 ${commentPage.pageInfo.total} 条` : `${comments.length} 条`}</small></header>
      {commentPage.pageInfo?.hasMore ? <button type="button" disabled={commentPage.pending} onClick={() => void commentPage.loadMore()}>加载更多评论</button> : null}
      {commentPage.error ? <div role="alert">{commentPage.error}<button type="button" disabled={commentPage.pending} onClick={() => void commentPage.retry()}>重试评论</button></div> : null}
      <div className="dashboard-detail-list dashboard-collaboration-comments">
        {comments.map((item) => <article key={item.id} className="has-icon dashboard-collaboration-comment">
          <MessageSquarePlus aria-hidden="true" />
          <span><strong>{item.author.name}</strong><DocumentMarkdownRenderer markdown={item.contentMarkdown} /></span>
        </article>)}
        {comments.length === 0 ? <p className="dashboard-footnote">还没有评论。</p> : null}
      </div>
      {canComment ? <div className="dashboard-detail-compose">
        <textarea aria-label="评论内容" value={comment} onChange={(event) => setComment(event.target.value)} placeholder="补充进度、风险或需要确认的内容" />
        <button type="button" disabled={pending || !comment.trim()} onClick={() => void addComment()} className="dashboard-primary-button"><MessageSquarePlus size={14} />添加评论</button>
      </div> : null}
    </section>
      <section className="dashboard-detail-section">
        <header><strong>协作设置</strong><small>{members.length} 位协作者</small></header>
        {blocker ? <div className="dashboard-detail-blocker"><AlertTriangle size={14} />{blocker.reason}{canChangeStatus ? <button disabled={pending} onClick={() => void request(`/api/tasks/${encodeURIComponent(taskId)}/commands/resolve_blocker`, "POST", { blockerId: blocker.id })}>解除</button> : null}</div> : canChangeStatus ? <details className="dashboard-detail-inline-disclosure"><summary>添加阻塞</summary><form onSubmit={(event) => { event.preventDefault(); const reason = String(new FormData(event.currentTarget).get("reason") ?? ""); void request(`/api/tasks/${encodeURIComponent(taskId)}/commands/add_blocker`, "POST", { reason }); }}><input name="reason" aria-label="阻塞原因" /><button type="submit">添加阻塞</button></form></details> : null}
        <div className="dashboard-detail-setting-group"><strong>协作者</strong><div className="dashboard-detail-chip-row">{members.map((member) => <span key={member.userId}>{member.user?.name ?? member.userId} · {member.role}</span>)}</div>{canManageMembers ? <div className="dashboard-detail-inline-form"><select aria-label="添加协作者" defaultValue="" onChange={(event) => { if (event.target.value) void request(`/api/tasks/${encodeURIComponent(taskId)}/members`, "POST", { userId: event.target.value, role: "participant" }); }}><option value="">选择参与人</option>{availableMembers.map((member) => <option key={member.id} value={member.id}>{member.name}</option>)}</select><UserPlus size={16} /></div> : null}</div>
        <div className="dashboard-detail-setting-group"><strong>标签</strong><div className="dashboard-detail-chip-row">{assignedLabels.map((label) => <button disabled={!canEdit || pending} key={label.id} style={{ color: label.color, borderColor: label.color }} onClick={() => void request(`/api/tasks/${encodeURIComponent(taskId)}/labels`, "DELETE", { labelId: label.id })}>{label.name}</button>)}</div>{canEdit ? <select aria-label="添加任务标签" defaultValue="" onChange={(event) => { if (event.target.value) void request(`/api/tasks/${encodeURIComponent(taskId)}/labels`, "POST", { labelId: event.target.value }); }}><option value="">添加标签</option>{availableLabels.map((label) => <option key={label.id} value={label.id}>{label.name}</option>)}</select> : null}</div>
        <div className="dashboard-detail-setting-group"><strong>提醒</strong>{reminderCollection.pageInfo ? <small>已加载 {reminders.length} / 共 {reminderCollection.pageInfo.total} 个提醒</small> : null}{reminderCollection.pageInfo?.hasMore ? <button type="button" disabled={reminderCollection.pending} onClick={() => void reminderCollection.loadMore()}>加载更多提醒</button> : null}{reminderCollection.error ? <div role="alert">{reminderCollection.error}<button type="button" onClick={() => void reminderCollection.retry()}>重试提醒</button></div> : null}{canComment ? <form className="dashboard-detail-inline-form" onSubmit={(event) => { event.preventDefault(); const remindAt = String(new FormData(event.currentTarget).get("remindAt") ?? ""); if (remindAt) void addReminder(new Date(remindAt).toISOString()); }}><input name="remindAt" aria-label="提醒时间" type="datetime-local" /><button type="submit" aria-label="创建提醒" title="创建提醒"><BellPlus size={15} /></button></form> : null}<div className="dashboard-detail-meta-list">{reminders.map((item) => <span key={item.id}>{new Date(item.remindAt).toLocaleString("zh-CN")} · {item.status}</span>)}</div></div>
      </section>
    </div>
    <div className="dashboard-detail-side">
      {evidence ? <div className="dashboard-task-evidence-slot">{evidence}</div> : null}
      <section className="dashboard-detail-section">
        <header><strong>活动</strong><small>{activityPage.pageInfo ? `已加载 ${activities.length} / 共 ${activityPage.pageInfo.total} 条` : `${activities.length} 条`}</small></header>
        {activityPage.pageInfo?.hasMore ? <button type="button" disabled={activityPage.pending} onClick={() => void activityPage.loadMore()}>加载更多活动</button> : null}
        {activityPage.error ? <div role="alert">{activityPage.error}<button type="button" disabled={activityPage.pending} onClick={() => void activityPage.retry()}>重试活动</button></div> : null}
        <ol className="dashboard-detail-timeline">{activities.map((item) => <li key={item.id}><time>{new Date(item.createdAt).toLocaleString("zh-CN")}</time><span>{item.message}</span></li>)}</ol>
      </section>
    </div>
    {message ? <div role="alert" className="dashboard-detail-message">{message}</div> : null}
  </div>;
}
