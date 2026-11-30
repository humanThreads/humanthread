"use client";

import { CornerDownRight, Download, FileText, Link2, ListPlus, Paperclip, Plus, Search, Trash2, X } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { createTaskCommandId } from "../../../lib/tasks/task-command-id";
import { useTaskDetailCollection } from "./use-task-detail-collection";
import type { TaskCollectionPageInfo, TaskDetailCollections } from "../../../lib/tasks/task-detail-pagination";

type RelationTaskRow = { id: string; type: string; successorTask: { id: string; title: string; statusCategory: string | null } };
type DependentTaskRow = { id: string; type: string; predecessorTask: { id: string; title: string; statusCategory: string | null } };
type RelationCandidate = { id: string; shortId: string | null; title: string; statusCategory: string | null; project: { name: string } | null };

export function TaskRelations({ taskId, canEdit, childTasks: initialChildTasks, childPage, includeArchived, outgoingDependencies: initialOutgoing, incomingDependencies: initialIncoming, collectionPages, members, documents, attachments }: {
  taskId: string; canEdit: boolean; childPage?: TaskCollectionPageInfo | undefined; includeArchived?: boolean | undefined;
  childTasks: Array<{ id: string; title: string; statusCategory: string | null }>;
  collectionPages?: Pick<TaskDetailCollections, "predecessorDependencies" | "successorDependencies" | "attachments" | "documentLinks"> | undefined;
  outgoingDependencies: RelationTaskRow[];
  incomingDependencies: DependentTaskRow[];
  members: Array<{ id: string; name: string }>;
  documents: Array<{ id?: string; createdAt?: Date | string; document: { id: string; title: string; path: string; version: number } }>;
  attachments: Array<{ id: string; originalName: string; mimeType: string; byteSize: number | bigint; createdAt: Date | string }>;
}) {
  const router = useRouter();
  const lifetime = useMemo(() => ({ taskId, initialChildTasks, childPage, initialOutgoing, initialIncoming, attachments, collectionPages, documents }), [taskId, initialChildTasks, childPage, initialOutgoing, initialIncoming, attachments, collectionPages, documents]);
  const mountedProjection = useRef<unknown>(null);
  const children = useTaskDetailCollection({ taskId, collection: "childTasks", initialItems: initialChildTasks, initialPage: childPage, includeArchived, generation: lifetime });
  const childTasks = children.items;
  const outgoing = useTaskDetailCollection({ taskId, collection: "predecessorDependencies", initialItems: initialOutgoing, initialPage: collectionPages?.predecessorDependencies, includeArchived, generation: lifetime });
  const incoming = useTaskDetailCollection({ taskId, collection: "successorDependencies", initialItems: initialIncoming, initialPage: collectionPages?.successorDependencies, includeArchived, generation: lifetime });
  const attachmentPage = useTaskDetailCollection({ taskId, collection: "attachments", initialItems: attachments, initialPage: collectionPages?.attachments, includeArchived, generation: lifetime });
  const outgoingDependencies = outgoing.items;
  const incomingDependencies = incoming.items;
  const [legacyItems, setItems] = useState(attachments);
  const items = attachmentPage.pageInfo ? attachmentPage.items : legacyItems;
  const initialDocuments = useMemo(() => documents.map((link) => ({ ...link, id: link.id ?? link.document.id })), [documents]);
  const documentPage = useTaskDetailCollection({ taskId, collection: "documentLinks", initialItems: initialDocuments, initialPage: collectionPages?.documentLinks, includeArchived, generation: lifetime });
  const [legacyDocuments, setLinkedDocuments] = useState(documents);
  const linkedDocuments = documentPage.pageInfo ? documentPage.items : legacyDocuments;
  const [documentPickerOpen, setDocumentPickerOpen] = useState(false);
  const [documentQuery, setDocumentQuery] = useState("");
  const [documentResults, setDocumentResults] = useState<Array<{ id: string; title: string; path: string; version: number }>>([]);
  const [relationPanel, setRelationPanel] = useState<"child" | "link" | null>(null);
  const [childTitle, setChildTitle] = useState("");
  const [childAssignee, setChildAssignee] = useState("");
  const [relationType, setRelationType] = useState<"blocks" | "relates">("blocks");
  const [relationQuery, setRelationQuery] = useState("");
  const [relationResults, setRelationResults] = useState<RelationCandidate[]>([]);
  const [relationPending, setRelationPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  useEffect(() => {
    mountedProjection.current = lifetime;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setRelationPending(false); setMessage(null);
    return () => { mountedProjection.current = null; };
  }, [lifetime]);
  const blockingTasks = incomingDependencies.filter((item) => item.type === "blocks");
  const blockedTasks = outgoingDependencies.filter((item) => item.type === "blocks");
  const relatedTasks = [
    ...incomingDependencies.filter((item) => item.type !== "blocks").map((item) => ({ id: item.id, task: item.predecessorTask })),
    ...outgoingDependencies.filter((item) => item.type !== "blocks").map((item) => ({ id: item.id, task: item.successorTask })),
  ];
  const relationCount = blockingTasks.length + blockedTasks.length + relatedTasks.length;
  // Results only describe the current query. Deriving the visible list keeps a
  // cleared query from showing the previous search's candidates.
  const visibleRelationResults = relationQuery.trim() ? relationResults : [];
  useEffect(() => {
    if (!canEdit || !documentPickerOpen || !documentQuery.trim()) return;
    const timer = window.setTimeout(() => {
      void fetch(`/api/tasks/${encodeURIComponent(taskId)}/documents?q=${encodeURIComponent(documentQuery)}`).then((response) => response.json()).then((body: { documents?: typeof documentResults }) => setDocumentResults(body.documents ?? [])).catch(() => setDocumentResults([]));
    }, 180);
    return () => window.clearTimeout(timer);
  }, [canEdit, documentPickerOpen, documentQuery, taskId]);
  useEffect(() => {
    if (!canEdit || relationPanel !== "link" || !relationQuery.trim()) {
      return;
    }
    const timer = window.setTimeout(() => {
      void fetch(`/api/tasks/${encodeURIComponent(taskId)}/relations?q=${encodeURIComponent(relationQuery)}`)
        .then((response) => response.json())
        .then((body: { candidates?: RelationCandidate[] }) => setRelationResults(body.candidates ?? []))
        .catch(() => setRelationResults([]));
    }, 180);
    return () => window.clearTimeout(timer);
  }, [canEdit, relationPanel, relationQuery, taskId]);
  function resetRelationPanel() {
    setRelationPanel(null);
    setChildTitle("");
    setChildAssignee("");
    setRelationQuery("");
    setRelationResults([]);
  }
  async function createChildTask() {
    const title = childTitle.trim();
    if (!title) return;
    setRelationPending(true); setMessage(null);
    try {
      const response = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/relations`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "create_child", commandId: createTaskCommandId(), title, ...(childAssignee ? { assigneeUserId: childAssignee } : {}) }),
      });
      const body = await response.json() as { ok?: boolean; result?: { taskId: string; shortId: string | null }; error?: string };
      if (mountedProjection.current !== lifetime) return;
      if (!response.ok || !body.ok || !body.result) throw new Error(body.error ?? "子任务创建失败");
      setMessage(body.result.shortId ? `子任务 ${body.result.shortId} 已创建` : "子任务已创建");
      resetRelationPanel();
      if (childPage) await children.refresh();
      if (mountedProjection.current === lifetime) router.refresh();
    } catch (error) { if (mountedProjection.current === lifetime) setMessage(error instanceof Error ? error.message : "子任务创建失败"); }
    finally { if (mountedProjection.current === lifetime) setRelationPending(false); }
  }
  async function linkTask(relatedTaskId: string) {
    setRelationPending(true); setMessage(null);
    try {
      const response = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/relations`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "link", relatedTaskId, relationType }),
      });
      const body = await response.json() as { ok?: boolean; error?: string };
      if (mountedProjection.current !== lifetime) return;
      if (!response.ok || !body.ok) throw new Error(body.error ?? "任务关联失败");
      setMessage(relationType === "blocks" ? "已添加前置依赖" : "已建立相关任务关联");
      resetRelationPanel();
      await Promise.all([incoming.refresh(), outgoing.refresh()]);
      if (mountedProjection.current === lifetime) router.refresh();
    } catch (error) { if (mountedProjection.current === lifetime) setMessage(error instanceof Error ? error.message : "任务关联失败"); }
    finally { if (mountedProjection.current === lifetime) setRelationPending(false); }
  }
  async function unlink(query: string, done: string) {
    setRelationPending(true); setMessage(null);
    try {
      const response = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/relations?${query}`, { method: "DELETE" });
      const body = await response.json() as { ok?: boolean; error?: string };
      if (mountedProjection.current !== lifetime) return;
      if (!response.ok || !body.ok) throw new Error(body.error ?? "解除关联失败");
      setMessage(collectionPages ? `${done}。列表已刷新至首屏。` : done);
      if (query.startsWith("dependencyId=")) await Promise.all([incoming.refresh(), outgoing.refresh()]);
      if (mountedProjection.current === lifetime) router.refresh();
    } catch (error) { if (mountedProjection.current === lifetime) setMessage(error instanceof Error ? error.message : "解除关联失败"); }
    finally { if (mountedProjection.current === lifetime) setRelationPending(false); }
  }
  async function addDocument(documentId: string) {
    const response = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/documents`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ documentId }) });
    const body = await response.json() as { ok: boolean; link?: unknown; error?: string };
    if (mountedProjection.current !== lifetime) return;
    if (response.ok && body.ok) {
      setDocumentQuery(""); setDocumentResults([]); setDocumentPickerOpen(false);
      if (documentPage.pageInfo) { setMessage("文档已关联。列表已刷新至首屏，新关联可能在后续页中。"); await documentPage.refresh(); }
      else { const document = documentResults.find((item) => item.id === documentId); if (document) setLinkedDocuments((current) => [...current, { document }]); setMessage("文档已关联"); }
      if (mountedProjection.current === lifetime) router.refresh();
    } else setMessage(body.error ?? "文档关联失败");
  }
  async function removeDocument(documentId: string) {
    const response = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/documents?documentId=${encodeURIComponent(documentId)}`, { method: "DELETE" });
    const body = await response.json() as { ok: boolean; error?: string };
    if (mountedProjection.current !== lifetime) return;
    if (response.ok && body.ok) {
      if (documentPage.pageInfo) { setMessage("文档关联已解除。列表已刷新至首屏。"); await documentPage.refresh(); }
      else { setLinkedDocuments((current) => current.filter((item) => item.document.id !== documentId)); setMessage("文档关联已解除"); }
      if (mountedProjection.current === lifetime) router.refresh();
    } else setMessage(body.error ?? "解除文档关联失败");
  }
  async function upload(file: File) {
    const data = new FormData(); data.set("file", file); setMessage(null);
    const response = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/attachments`, { method: "POST", body: data });
    const body = await response.json() as { ok: boolean; attachment?: (typeof attachments)[number]; error?: string };
    if (mountedProjection.current !== lifetime) return;
    if (response.ok && body.ok && body.attachment) {
      if (attachmentPage.pageInfo) { setMessage("附件已上传。列表已刷新至首屏，新附件可能在后续页中。"); await attachmentPage.refresh(); }
      else { setItems((current) => [...current, body.attachment!]); setMessage("附件已上传"); }
      if (mountedProjection.current === lifetime) router.refresh();
    }
    else setMessage(body.error ?? "附件上传失败");
  }
  async function remove(id: string) {
    const response = await fetch(`/api/task-attachments/${encodeURIComponent(id)}`, { method: "DELETE" });
    const body = await response.json() as { ok: boolean; error?: string };
    if (mountedProjection.current !== lifetime) return;
    if (response.ok && body.ok) {
      if (attachmentPage.pageInfo) { setMessage("附件已删除。列表已刷新至首屏。"); await attachmentPage.refresh(); }
      else setItems((current) => current.filter((item) => item.id !== id));
      if (mountedProjection.current === lifetime) router.refresh();
    } else setMessage(body.error ?? "附件删除失败");
  }
  return <div className="dashboard-detail-grid dashboard-detail-grid--pair" aria-label="任务关联">
    <section className="dashboard-detail-section">
      <header><strong>关联文档</strong><small>{documentPage.pageInfo ? `已加载 ${linkedDocuments.length} / 共 ${documentPage.pageInfo.total} 个文档` : `${linkedDocuments.length} 个`}</small>{canEdit ? <button type="button" aria-label="关联文档" title="关联文档" onClick={() => { setDocumentPickerOpen((value) => !value); setDocumentQuery(""); setDocumentResults([]); }} className="dashboard-secondary-button"><Link2 size={13} />关联文档</button> : null}</header>
      {documentPage.pageInfo?.hasMore ? <button type="button" disabled={documentPage.pending} onClick={() => void documentPage.loadMore()}>加载更多关联文档</button> : null}
      {documentPage.error ? <div role="alert">{documentPage.error}<button type="button" disabled={documentPage.pending} onClick={() => void documentPage.retry()}>重试关联文档</button></div> : null}
      {documentPickerOpen ? <div className="dashboard-detail-inline-form dashboard-document-picker"><input autoFocus aria-label="搜索可关联文档" value={documentQuery} onChange={(event) => setDocumentQuery(event.target.value)} placeholder="搜索文档" /><button type="button" aria-label="取消关联文档" onClick={() => { setDocumentPickerOpen(false); setDocumentQuery(""); setDocumentResults([]); }} className="dashboard-secondary-button">取消</button></div> : null}
      <div className="dashboard-detail-list">
        {linkedDocuments.map((item) => <div key={item.id ?? item.document.id} className="has-icon"><FileText aria-hidden="true" /><Link href={`/documents/${item.document.id}?fromTask=${encodeURIComponent(taskId)}`}><strong>{item.document.title}</strong><small>{item.document.path} · v{item.document.version}</small></Link>{canEdit ? <button type="button" aria-label={`解除${item.document.title}关联`} title="解除文档关联" onClick={() => void removeDocument(item.document.id)}>解除</button> : null}</div>)}
        {documentResults.map((item) => <button type="button" key={item.id} onClick={() => void addDocument(item.id)} className="has-icon"><FileText aria-hidden="true" /><span><strong>关联“{item.title}”</strong><small>{item.path}</small></span></button>)}
        {linkedDocuments.length === 0 && documentResults.length === 0 ? <p className="dashboard-footnote">暂无关联文档</p> : null}
      </div>
    </section>
    <section className="dashboard-detail-section">
      <header><strong>附件</strong><small>{attachmentPage.pageInfo ? `已加载 ${items.length} / 共 ${attachmentPage.pageInfo.total} 个` : `${items.length} 个`}</small>{canEdit ? <label className="dashboard-secondary-button dashboard-upload-button"><Paperclip size={13} />上传<input aria-label="上传任务附件" type="file" className="sr-only" onChange={(event) => { const file = event.target.files?.[0]; if (file) void upload(file); }} /></label> : null}</header>
      {attachmentPage.pageInfo?.hasMore ? <button type="button" disabled={attachmentPage.pending} onClick={() => void attachmentPage.loadMore()}>加载更多附件</button> : null}
      {attachmentPage.error ? <div role="alert">{attachmentPage.error}<button type="button" disabled={attachmentPage.pending} onClick={() => void attachmentPage.retry()}>重试附件</button></div> : null}
      <div className="dashboard-detail-list dashboard-attachment-rows">
        {items.map((item) => <div key={item.id} className="has-icon"><Paperclip aria-hidden="true" /><span><strong>{item.originalName}</strong><small>{item.mimeType} · {formatBytes(item.byteSize)}</small></span><span className="dashboard-detail-row-actions"><a aria-label={`下载${item.originalName}`} title={`下载${item.originalName}`} href={`/api/task-attachments/${item.id}`}><Download size={14} /></a>{canEdit ? <button aria-label={`删除${item.originalName}`} title={`删除${item.originalName}`} onClick={() => void remove(item.id)}><Trash2 size={14} /></button> : null}</span></div>)}
        {items.length === 0 ? <p className="dashboard-footnote">暂无附件</p> : null}
      </div>
    </section>
    <section className="dashboard-detail-section dashboard-detail-section--wide">
      <header>
        <strong>子任务与依赖</strong>
        <small>{children.pageInfo?.total ?? childTasks.length} 个子任务 · {(outgoing.pageInfo?.total ?? outgoingDependencies.length) + (incoming.pageInfo?.total ?? incomingDependencies.length)} 个依赖</small>
        {children.pageInfo ? <small>已加载 {childTasks.length} 个子任务</small> : null}
        {children.pageInfo?.hasMore ? <button type="button" disabled={children.pending} onClick={() => void children.loadMore()}>加载更多子任务</button> : null}
        {children.error ? <div role="alert">{children.error}<button type="button" disabled={children.pending} onClick={() => void children.retry()}>重试子任务</button></div> : null}
        {canEdit ? <div className="dashboard-decision-actions">
          <button type="button" aria-pressed={relationPanel === "child"} onClick={() => setRelationPanel((current) => current === "child" ? null : "child")} className="dashboard-secondary-button"><ListPlus size={13} />创建子任务</button>
          <button type="button" aria-pressed={relationPanel === "link"} onClick={() => setRelationPanel((current) => current === "link" ? null : "link")} className="dashboard-secondary-button"><Link2 size={13} />关联任务</button>
        </div> : null}
      </header>
      {relationPanel === "child" ? <form className="dashboard-relation-compose" onSubmit={(event) => { event.preventDefault(); void createChildTask(); }}>
        <label className="dashboard-relation-compose__field"><span>子任务标题</span><input autoFocus required maxLength={191} aria-label="子任务标题" value={childTitle} onChange={(event) => setChildTitle(event.target.value)} placeholder="拆出一件可独立验收的事" /></label>
        <label className="dashboard-relation-compose__field"><span>负责人（可选）</span><select aria-label="子任务负责人" value={childAssignee} onChange={(event) => setChildAssignee(event.target.value)}><option value="">未指派</option>{members.map((member) => <option key={member.id} value={member.id}>{member.name}</option>)}</select></label>
        <div className="dashboard-relation-compose__actions">
          <button type="button" onClick={resetRelationPanel} className="dashboard-secondary-button">取消</button>
          <button type="submit" disabled={relationPending || !childTitle.trim()} className="dashboard-primary-button"><Plus size={13} />创建子任务</button>
        </div>
      </form> : null}
      {relationPanel === "link" ? <div className="dashboard-relation-compose">
        <label className="dashboard-relation-compose__field"><span>关联方式</span><select aria-label="关联方式" value={relationType} onChange={(event) => setRelationType(event.target.value as "blocks" | "relates")}><option value="blocks">前置依赖 · 所选任务完成后才能开始本任务</option><option value="relates">相关任务 · 仅建立引用关系</option></select></label>
        <label className="dashboard-relation-compose__field"><span>任务号或标题</span><span className="dashboard-relation-search"><Search aria-hidden="true" size={13} /><input autoFocus aria-label="搜索任务" value={relationQuery} onChange={(event) => setRelationQuery(event.target.value)} placeholder="例如 HT100052 或任务标题" /></span></label>
        <div className="dashboard-relation-results" aria-live="polite">
          {visibleRelationResults.map((candidate) => <button type="button" key={candidate.id} disabled={relationPending} onClick={() => void linkTask(candidate.id)} className="dashboard-relation-results__row"><span><strong>{candidate.title}</strong><small>{candidate.shortId ?? "无任务号"} · {candidate.statusCategory ?? "未分类"}{candidate.project ? ` · ${candidate.project.name}` : ""}</small></span><span className="dashboard-relation-results__action"><Link2 size={13} />关联</span></button>)}
          {relationQuery.trim() && visibleRelationResults.length === 0 ? <p className="dashboard-footnote">没有匹配的候选任务，任务依赖仅支持同一项目内任务。</p> : null}
          {!relationQuery.trim() ? <p className="dashboard-footnote">输入任务号或标题，从同一项目的候选中选择关联。</p> : null}
        </div>
        <div className="dashboard-relation-compose__actions"><button type="button" onClick={resetRelationPanel} className="dashboard-secondary-button"><X size={13} />收起</button></div>
      </div> : null}
      {outgoing.pageInfo || incoming.pageInfo ? <p>依赖分组显示已加载项</p> : null}
      {outgoing.pageInfo?.hasMore ? <button type="button" disabled={outgoing.pending} onClick={() => void outgoing.loadMore()}>加载更多后向依赖</button> : null}
      {incoming.pageInfo?.hasMore ? <button type="button" disabled={incoming.pending} onClick={() => void incoming.loadMore()}>加载更多前向依赖</button> : null}
      {outgoing.error ? <div role="alert">{outgoing.error}<button type="button" disabled={outgoing.pending} onClick={() => void outgoing.retry()}>重试后向依赖</button></div> : null}
      {incoming.error ? <div role="alert">{incoming.error}<button type="button" disabled={incoming.pending} onClick={() => void incoming.retry()}>重试前向依赖</button></div> : null}
      <div className="dashboard-detail-list dashboard-relation-rows">
        {childTasks.map((task) => <div key={task.id} className="has-icon"><CornerDownRight aria-hidden="true" /><Link href={`/tasks/${task.id}`}><strong>{task.title}</strong><small>子任务 · {task.statusCategory ?? "未分类"}</small></Link>{canEdit ? <button type="button" disabled={relationPending} aria-label={`解除子任务${task.title}`} title="解除子任务关系" onClick={() => void unlink(`childTaskId=${encodeURIComponent(task.id)}`, "已解除子任务关系")}><X size={14} /></button> : null}</div>)}
        {blockingTasks.map((item) => <div key={item.id} className="has-icon"><Link2 aria-hidden="true" /><Link href={`/tasks/${item.predecessorTask.id}`}><strong>{item.predecessorTask.title}</strong><small>前置任务 · {item.predecessorTask.statusCategory ?? "未分类"}</small></Link>{canEdit ? <button type="button" disabled={relationPending} aria-label={`解除前置任务${item.predecessorTask.title}`} title="解除依赖" onClick={() => void unlink(`dependencyId=${encodeURIComponent(item.id)}`, "已解除任务依赖")}><X size={14} /></button> : null}</div>)}
        {blockedTasks.map((item) => <div key={item.id} className="has-icon"><Link2 aria-hidden="true" /><Link href={`/tasks/${item.successorTask.id}`}><strong>{item.successorTask.title}</strong><small>后置任务 · {item.successorTask.statusCategory ?? "未分类"}</small></Link>{canEdit ? <button type="button" disabled={relationPending} aria-label={`解除后置任务${item.successorTask.title}`} title="解除依赖" onClick={() => void unlink(`dependencyId=${encodeURIComponent(item.id)}`, "已解除任务依赖")}><X size={14} /></button> : null}</div>)}
        {relatedTasks.map((item) => <div key={item.id} className="has-icon"><Link2 aria-hidden="true" /><Link href={`/tasks/${item.task.id}`}><strong>{item.task.title}</strong><small>相关任务 · {item.task.statusCategory ?? "未分类"}</small></Link>{canEdit ? <button type="button" disabled={relationPending} aria-label={`解除相关任务${item.task.title}`} title="解除关联" onClick={() => void unlink(`dependencyId=${encodeURIComponent(item.id)}`, "已解除任务关联")}><X size={14} /></button> : null}</div>)}
        {childTasks.length === 0 && relationCount === 0 ? <p className="dashboard-footnote">暂无子任务或依赖，可用“创建子任务”或“关联任务”补充。</p> : null}
      </div>
    </section>
    {message ? <div role={message.includes("失败") ? "alert" : "status"} className="dashboard-detail-message dashboard-detail-section--wide">{message}</div> : null}
  </div>;
}

function formatBytes(value: number | bigint): string {
  const bytes = typeof value === "bigint" ? Number(value) : value;
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
