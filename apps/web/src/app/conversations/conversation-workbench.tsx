"use client";

import { ChevronRight, FolderOpen, MessageSquareText, PanelLeftClose, PanelLeftOpen, Paperclip, Plus, Search, Send, Users } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import styles from "./conversation-workbench.module.css";

export interface ConversationSummary {
  id: string;
  title: string;
  projectId: string;
  projectName: string;
  participantCount: number;
  taskTitles: string[];
  messageCount: number;
  lastMessage: { body: string; createdAt: string } | null;
}
interface ChatAttachmentView { id: string; originalName: string; mimeType: string; byteSize: number }
/** 结构化发言人：让智能团队消息不再被误显示为「我」。 */
export interface MessageSpeaker {
  kind: "smart_team" | "smart_team_lead" | "smart_team_role";
  name?: string;
}

interface ChatMessageView {
  id: string; sequence: number; authorUserId: string; body: string; createdAt: string;
  attachments?: ChatAttachmentView[];
  speaker?: MessageSpeaker;
}
type CreateTab = "people" | "tasks";

/**
 * 会话发言人名称。
 *
 * 优先使用消息携带的结构化身份——模型输出没有固定前缀，
 * 靠正则猜前缀会把智能团队回复误判成「我」。
 */
export function teamSpeaker(body: string, speaker?: MessageSpeaker | null): string | null {
  if (speaker) {
    if (speaker.kind === "smart_team") return "智能团队";
    if (speaker.kind === "smart_team_lead") return "团队负责人";
    if (speaker.kind === "smart_team_role") return speaker.name?.trim() || "智能员工";
  }
  const bracket = /^【([^】]{1,12})】/u.exec(body.trim());
  if (bracket?.[1]) return bracket[1];
  const role = /^(品牌策划|文案|视觉|公关审核|品牌负责人|团队负责人|智能团队)[：:]/u.exec(body.trim());
  if (role?.[1]) return role[1];
  if (body.trim().startsWith("任务已派发给")) return "智能团队";
  return null;
}

function timeLabel(value: string | null): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  if (date.toDateString() === now.toDateString()) return new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit" }).format(date);
  return new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit" }).format(date);
}

export function ConversationWorkbench({ conversations, currentUserDigest, authorNames = {}, members, projects, taskOptions, mentions }: {
  conversations: readonly ConversationSummary[];
  currentUserDigest: string;
  authorNames?: Readonly<Record<string, string>>;
  members: readonly { id: string; name: string }[];
  projects: readonly { id: string; name: string }[];
  taskOptions: readonly { id: string; shortId?: string; title: string; projectId: string; projectName: string }[];
  /** @ 可提及对象：项目、知识库、智能员工。 */
  mentions?: {
    /** 任务：shortId 便于快速搜索，例如 @HT10010。 */
    tasks: readonly { id: string; shortId: string; name: string }[];
    /** 团队：@ 后该团队全部智能成员加入会话。 */
    teams?: readonly { id: string; name: string }[];
    knowledge: readonly { id: string; name: string }[];
    agents: readonly { id: string; name: string }[];
  };
}) {
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState(conversations[0]?.id ?? "");
  const [messages, setMessages] = useState<ChatMessageView[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  // 待发送的附件：先上传拿到 id，发送时随消息一起提交。
  const [pendingAttachments, setPendingAttachments] = useState<ChatAttachmentView[]>([]);
  const [uploading, setUploading] = useState(false);
  // @ 提及：从光标前的最后一个 @ 起算查询词。
  // null 表示弹窗关闭；"" 表示刚输入 @、还没输入关键词。
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  // 工作区折叠状态：按项目记住，刷新后从 localStorage 恢复。
  // 工作区分组折叠状态：按项目记住，刷新后保持。
  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(() => {
    if (typeof window === "undefined") return new Set();
    try {
      const raw = window.localStorage.getItem("humanthread.collapsed-projects");
      const parsed = raw ? JSON.parse(raw) as unknown : [];
      return new Set(Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : []);
    } catch { return new Set(); }
  });

  // 侧栏收起状态：参考 DSH，收起后会话区独占宽度；持久化到 localStorage。
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    try { return window.localStorage.getItem("humanthread.sidebar-collapsed") === "true"; } catch { return false; }
  });

  // 已插入的提及（结构化），发送时随消息提交，让智能团队知道点了谁。
  const [pickedMentions, setPickedMentions] = useState<{
    tasks: { id: string; shortId: string; name: string }[];
    teams: { id: string; name: string }[];
    knowledge: { id: string; name: string }[];
    agents: { id: string; name: string }[];
  }>({ tasks: [], teams: [], knowledge: [], agents: [] });
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  // 消息容器：用于打开会话时定位到最新，以及判断用户是否在底部。
  const logRef = useRef<HTMLDivElement | null>(null);
  const stickToBottom = useRef(true);
  const [createOpen, setCreateOpen] = useState(false);
  const [createTitle, setCreateTitle] = useState("");
  const [createProjectId, setCreateProjectId] = useState(projects[0]?.id ?? "");
  const [createPending, setCreatePending] = useState(false);
  const selected = conversations.find((item) => item.id === selectedId) ?? conversations[0];
  const visible = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (!keyword) return conversations;
    return conversations.filter((item) => `${item.title} ${item.projectName} ${item.taskTitles.join(" ")}`.toLowerCase().includes(keyword));
  }, [conversations, query]);

  // 搜索时按关键词过滤，再按项目分组。
  /** 收起/展开侧栏，并持久化。 */
  function toggleSidebar() {
    setSidebarCollapsed((current) => {
      const next = !current;
      if (typeof window !== "undefined") {
        try { window.localStorage.setItem("humanthread.sidebar-collapsed", String(next)); } catch { /* 忽略 */ }
      }
      return next;
    });
  }

  // 按项目分组，便于在同一工作区内查看会话。
  const projectGroups = useMemo(() => groupConversationsByProject(visible), [visible]);

  /** 折叠/展开一个工作区，并持久化。 */
  function toggleProject(projectId: string) {
    setCollapsedProjects((current) => {
      const next = new Set(current);
      if (next.has(projectId)) next.delete(projectId); else next.add(projectId);
      if (typeof window !== "undefined") {
        try { window.localStorage.setItem("humanthread.collapsed-projects", JSON.stringify([...next])); } catch { /* 忽略 */ }
      }
      return next;
    });
  }

  useEffect(() => {
    if (!selected) { setSelectedId(""); setMessages([]); return; }
    if (selected.id !== selectedId) setSelectedId(selected.id);
    const controller = new AbortController();
    setLoading(true); setError(null);
    void fetch(`/api/conversations/${encodeURIComponent(selected.id)}/chat`, { headers: { accept: "application/json" }, signal: controller.signal })
      .then(async (response) => {
        const body = await response.json() as { ok?: boolean; view?: { messages?: ChatMessageView[] }; error?: string };
        if (!response.ok || body.ok !== true) throw new Error(body.error ?? "会话加载失败");
        setMessages(Array.isArray(body.view?.messages) ? body.view.messages : []);
      })
      .catch((reason: unknown) => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "会话加载失败"); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [selected, selectedId]);

  /** 按 sequence 去重合并新消息，保持升序。 */
  const mergeMessages = useCallback((incoming: readonly ChatMessageView[]) => {
    if (incoming.length === 0) return;
    setMessages((current) => {
      const byId = new Map(current.map((message) => [message.id, message]));
      for (const message of incoming) byId.set(message.id, message);
      return [...byId.values()].sort((left, right) => left.sequence - right.sequence);
    });
  }, []);

  /**
   * 轮询增量拉取：团队执行过程中产生的新消息会自动出现。
   * 页面不可见时暂停，恢复可见时立即补拉。
   */
  useEffect(() => {
    if (!selected) return;
    const conversationId = selected.id;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastSequence = 0;

    const poll = async (): Promise<void> => {
      if (stopped) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        timer = setTimeout(() => { void poll(); }, 5_000);
        return;
      }
      try {
        const response = await fetch(
          `/api/conversations/${encodeURIComponent(conversationId)}/chat?afterSequence=${lastSequence}`,
          { headers: { accept: "application/json" } },
        );
        if (response.ok) {
          const body = await response.json() as { ok?: boolean; view?: { messages?: ChatMessageView[] } };
          const incoming = body.ok === true && Array.isArray(body.view?.messages) ? body.view!.messages : [];
          if (incoming.length > 0) {
            lastSequence = Math.max(lastSequence, ...incoming.map((message) => message.sequence));
            mergeMessages(incoming);
          }
        }
      } catch {
        // 网络抖动下一轮继续，不打断界面。
      } finally {
        if (!stopped) timer = setTimeout(() => { void poll(); }, 3_000);
      }
    };

    void poll();
    const onVisible = () => { if (document.visibilityState === "visible") void poll(); };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisible);
    };
  }, [selected, mergeMessages]);

  /** 用户是否接近底部；只有接近时才自动跟随新消息，避免打断向上翻历史。 */
  const isNearBottom = (element: HTMLDivElement): boolean => (
    element.scrollHeight - element.scrollTop - element.clientHeight < 80
  );

  useEffect(() => {
    const element = logRef.current;
    if (!element) return;
    // 打开/切换会话、以及消息变化时定位到最新消息。
    if (stickToBottom.current) element.scrollTop = element.scrollHeight;
  }, [messages]);

  /** @ 候选：任务 / 知识库 / 智能员工，按关键词过滤；任务支持 shortId 前缀搜索。 */
  const mentionGroups = useMemo(() => {
    // mentionQuery === null 表示关闭，不渲染候选。
    if (!mentions || mentionQuery === null) return [];
    const keyword = (mentionQuery ?? "").trim().toLowerCase();
    const matches = (name: string) => !keyword || name.toLowerCase().includes(keyword);
    const taskItems = mentions.tasks.filter((task) => matches(task.name) || task.shortId.toLowerCase().includes(keyword));
    const knowledgeItems = mentions.knowledge.filter((item) => matches(item.name));
    const agentItems = mentions.agents.filter((item) => matches(item.name));
    const groups: Array<{ kind: "tasks" | "teams" | "knowledge" | "agents"; label: string;
      items: Array<{ id: string; name: string; shortId?: string }> }> = [];
    if (taskItems.length > 0) groups.push({ kind: "tasks", label: "任务", items: taskItems.map((task) => ({ id: task.id, name: task.name, shortId: task.shortId })) });
    const teamItems = (mentions.teams ?? []).filter((item) => matches(item.name));
    if (teamItems.length > 0) groups.push({ kind: "teams", label: "团队", items: teamItems });
    if (knowledgeItems.length > 0) groups.push({ kind: "knowledge", label: "知识库", items: knowledgeItems });
    if (agentItems.length > 0) groups.push({ kind: "agents", label: "智能员工", items: agentItems });
    return groups;
  }, [mentions, mentionQuery]);

  /** 根据光标位置判断是否正在输入 @，并取出查询词。 */
  function syncMentionQuery(value: string, caret: number) {
    const before = value.slice(0, caret);
    const at = before.lastIndexOf("@");
    if (at < 0) { setMentionQuery(null); return; }
    // @ 前必须是行首或空白，避免把邮箱之类误判成提及。
    const prev = at === 0 ? "" : before[at - 1];
    if (prev && !/\s/u.test(prev)) { setMentionQuery(null); return; }
    const query = before.slice(at + 1);
    // 查询词里出现空白说明已经结束这次提及。
    if (/\s/u.test(query)) { setMentionQuery(null); return; }
    setMentionQuery(query);
  }

  /** 选中候选：用 @名称 替换当前查询词。 */
  function pickMention(entry: { id: string; name: string; shortId?: string }, kind: "tasks" | "teams" | "knowledge" | "agents") {
    // 任务用 shortId 作为插入文本，便于人和模型快速定位。
    const name = entry.shortId ?? entry.name;
    setPickedMentions((current) => {
      if (kind === "tasks") {
        const shortId = entry.shortId ?? entry.name;
        if (current.tasks.some((item) => item.id === entry.id)) return current;
        return { ...current, tasks: [...current.tasks, { id: entry.id, shortId, name: entry.name }] };
      }
      const list = current[kind] as { id: string; name: string }[];
      if (list.some((item) => item.id === entry.id)) return current;
      return { ...current, [kind]: [...list, { id: entry.id, name: entry.name }] };
    });
    const element = textareaRef.current;
    const value = draft;
    const caret = element?.selectionStart ?? value.length;
    const before = value.slice(0, caret);
    const at = before.lastIndexOf("@");
    if (at < 0) { setPickedMentions((current) => current); return; }
    const next = `${value.slice(0, at)}@${name} ${value.slice(caret)}`;
    setDraft(next);
    setMentionQuery(null);
    // 光标落在插入内容之后。
    const position = at + name.length + 2;
    requestAnimationFrame(() => {
      element?.focus();
      element?.setSelectionRange(position, position);
    });
  }

  async function uploadFiles(files: FileList | null) {
    if (!files || files.length === 0 || !selected) return;
    setUploading(true); setError(null);
    try {
      const uploaded: ChatAttachmentView[] = [];
      for (const file of Array.from(files).slice(0, 10)) {
        const form = new FormData();
        form.append("file", file);
        const response = await fetch(`/api/conversations/${encodeURIComponent(selected.id)}/attachments`, {
          method: "POST", body: form,
        });
        const payload = await response.json() as { ok?: boolean; attachment?: ChatAttachmentView; error?: string };
        if (!response.ok || payload.ok !== true || !payload.attachment) throw new Error(payload.error ?? "附件上传失败");
        uploaded.push(payload.attachment);
      }
      setPendingAttachments((current) => [...current, ...uploaded].slice(0, 10));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "附件上传失败");
    } finally { setUploading(false); }
  }

  async function send() {
    const body = draft.trim();
    if ((!body && pendingAttachments.length === 0) || !selected || sending) return;
    setSending(true); setError(null);
    try {
      const response = await fetch(`/api/conversations/${encodeURIComponent(selected.id)}/chat`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          clientMessageId: crypto.randomUUID(),
          body: body || "（发送了附件）",
          ...(pendingAttachments.length > 0 ? { attachmentIds: pendingAttachments.map((item) => item.id) } : {}),
          ...(pickedMentions.tasks.length + pickedMentions.teams.length + pickedMentions.knowledge.length + pickedMentions.agents.length > 0
            ? { mentions: pickedMentions } : {}),
        }),
      });
      const payload = await response.json() as { ok?: boolean; error?: string; view?: { messages?: ChatMessageView[] } };
      if (!response.ok || payload.ok !== true) throw new Error(payload.error ?? "消息发送失败");
      setDraft("");
      setPendingAttachments([]);
      setPickedMentions({ tasks: [], teams: [], knowledge: [], agents: [] });
      // 不发整页 reload：立即用返回结果做一次增量合并。
      if (payload.view) mergeMessages(payload.view.messages ?? []);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "消息发送失败"); }
    finally { setSending(false); }
  }

  async function createConversation() {
    if (createPending) return;
    const projectId = createProjectId || projects[0]?.id;
    if (!projectId) { setError("暂无可用项目"); return; }
    // 极简新建：不选人也不选任务，标题留空由服务端给默认名。
    const title = createTitle.trim() || "新的任务群聊";
    setCreatePending(true); setError(null);
    try {
      const response = await fetch("/api/conversations", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectId, title, clientCommandId: crypto.randomUUID(),

        }),
      });
      const payload = await response.json() as { ok?: boolean; error?: string; view?: { messages?: ChatMessageView[] } };
      if (!response.ok || payload.ok !== true) throw new Error(payload.error ?? "创建会话失败");
      window.location.reload();
    } catch (reason) { setError(reason instanceof Error ? reason.message : "创建会话失败"); }
    finally { setCreatePending(false); }
  }

  return <div className={styles.shell} aria-label="会话工作台" data-sidebar={sidebarCollapsed ? "collapsed" : "expanded"}>
    <aside className={styles.sidebar}>
      <header className={styles.sidebarHead}>
        {sidebarCollapsed ? null : <div className={styles.sidebarTitle}><strong>会话工作台</strong><small>{conversations.length} 个群聊会话</small></div>}
        <div className={styles.sidebarHeadActions}>
          {/* 收起后仍保留展开入口，避免无法恢复。 */}
          <button type="button" className={styles.iconButton} aria-label={sidebarCollapsed ? "展开侧栏" : "收起侧栏"}
            aria-expanded={!sidebarCollapsed} onClick={toggleSidebar}>
            {sidebarCollapsed ? <PanelLeftOpen aria-hidden="true" /> : <PanelLeftClose aria-hidden="true" />}
          </button>
          {!sidebarCollapsed ? <button type="button" className={styles.iconButton} aria-label="新建会话" onClick={() => setCreateOpen((value) => !value)}><Plus aria-hidden="true" /></button> : null}
        </div>
      </header>
      {createOpen ? <section className={styles.createPanel} aria-label="新建会话">
        {/* 极简：直接建一个空会话，成员/任务/团队都用 @ 在会话内追加。 */}
        <p className={styles.createHint}>直接创建后，在会话里用 @ 关联任务、拉入团队与成员。</p>
        <div className={styles.createActions}>
          <button type="button" className={styles.createButton} disabled={createPending} onClick={() => void createConversation()}>
            {createPending ? "创建中…" : "直接创建"}
          </button>
          <button type="button" className={styles.createCancel} disabled={createPending} onClick={() => setCreateOpen(false)}>取消</button>
        </div>
      </section> : null}
      {sidebarCollapsed ? null : <label className={styles.search}><Search aria-hidden="true" /><input aria-label="搜索任务会话" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索会话、项目或任务" /></label>}
      {sidebarCollapsed ? null : <div className={styles.list}>
        {/* 按项目（工作区）分组，可折叠；参考工作台的左栏习惯。 */}
        {/* 按项目分组并支持折叠，便于在同一工作区内查看会话。 */}
        {projectGroups.map((group) => {
          const collapsed = collapsedProjects.has(group.projectId);
          return <div key={group.projectId || "__none"} className={styles.projectGroup}>
            <button type="button" className={styles.projectGroupHeader} aria-expanded={!collapsed}
              onClick={() => toggleProject(group.projectId)}>
              <ChevronRight aria-hidden="true" data-collapsed={collapsed} className={styles.projectChevron} />
              <FolderOpen aria-hidden="true" className={styles.projectIcon} />
              <span className={styles.projectName}>{group.projectName}</span>
              <em>{group.conversations.length}</em>
            </button>
            {collapsed ? null : group.conversations.map((item) => (
              <button key={item.id} type="button" aria-current={item.id === selected?.id} className={styles.row} onClick={() => setSelectedId(item.id)}>
                <span className={styles.avatar}>{Array.from(item.title)[0] ?? "会"}</span>
                <span className={styles.rowBody}>
                  <span className={styles.rowTop}><strong>{item.title}</strong><time>{timeLabel(item.lastMessage?.createdAt ?? null)}</time></span>
                  <small>{item.participantCount} 人{item.taskTitles.length ? ` · ${item.taskTitles.length} 个任务` : ""}</small>
                  <span className={styles.preview}>{item.lastMessage?.body ?? "还没有消息，发一条开始协作"}</span>
                </span>
              </button>
            ))}
          </div>;
        })}
        {visible.length === 0 ? <p className={styles.noResult}>没有匹配的会话</p> : null}
      </div>}
    </aside>
    <section className={styles.chat}>
      {selected ? <>
        {/* 头部单行：标题在左、项目与人数靠右，减少一层高度。
            「添加任务」下拉已移除——@ 即可关联任务，避免重复入口。 */}
        <header className={styles.chatHead}>
          <strong>{selected.title}</strong>
          <small>{selected.projectName}{selected.participantCount ? ` · ${selected.participantCount} 人` : ""}</small>
        </header>
        {selected.taskTitles.filter((title) => title !== selected.title).length ? <div className={styles.taskChips}>{selected.taskTitles.filter((title) => title !== selected.title).map((title) => <span key={title}>{title}</span>)}</div> : null}
        <div className={styles.messages} role="log" aria-label="会话消息" ref={logRef}
          onScroll={(event) => { stickToBottom.current = isNearBottom(event.currentTarget); }}>
          {loading ? <p className={styles.hint}>正在加载会话…</p> : null}
          {messages.map((message) => {
            const team = teamSpeaker(message.body, message.speaker);
            // 智能团队的回复不属于任何人，不能显示成「我」。
            const own = !team && message.authorUserId === currentUserDigest;
            const speaker = team ?? (own ? "我" : authorNames[message.authorUserId] ?? "协作成员");
            return <div key={message.id} className={`${styles.message}${own ? ` ${styles.own}` : ""}`}>
              {!own ? <span className={styles.messageAvatar}>{team ? speaker.slice(0, 1) : "协"}</span> : null}
              <div className={styles.bubbleWrap}>{!own ? <small>{speaker}</small> : null}<div className={styles.bubble}>
                {message.body}
                {message.attachments && message.attachments.length > 0 ? <ul className={styles.attachments} aria-label="消息附件">
                  {message.attachments.map((item) => <li key={item.id}>
                    {item.mimeType.startsWith("image/")
                      ? <img src={`/api/chat-attachments/${item.id}`} alt={item.originalName} className={styles.attachmentImage} />
                      : <a href={`/api/chat-attachments/${item.id}`} download={item.originalName}>{item.originalName}</a>}
                  </li>)}
                </ul> : null}
              </div><time>{timeLabel(message.createdAt)}</time></div>
              {own ? <span className={`${styles.messageAvatar} ${styles.selfAvatar}`}>我</span> : null}
            </div>;
          })}
          {!loading && !messages.length ? <p className={styles.hint}>还没有消息，发一条开始任务协作。</p> : null}
        </div>
        <footer className={styles.composer}>
          {/* 输入框占满一行，工具按钮放在框内底部，和常见对话输入区一致。 */}
          <div className={styles.composerBox}>
            {/* 候选浮在输入框上方，不挤动布局。 */}
            {mentionGroups.length > 0 ? <div className={styles.mentionPopup} role="listbox" aria-label="提及候选">
              {mentionGroups.map((group) => <div key={group.label} className={styles.mentionGroup}>
                <div className={styles.mentionGroupLabel}>{group.label}</div>
                {group.items.map((item) => <button key={item.id} type="button" role="option" aria-selected={false}
                  className={styles.mentionItem} onClick={() => pickMention(item, group.kind)}>
                  {item.shortId ? <><span className={styles.mentionId}>{item.shortId}</span> {item.name}</> : item.name}
                </button>)}
              </div>)}
            </div> : null}
            {pendingAttachments.length > 0 ? <ul className={styles.pendingAttachments} aria-label="待发送附件">
              {pendingAttachments.map((item) => <li key={item.id}>
                <span>{item.originalName}</span>
                <button type="button" aria-label={`移除 ${item.originalName}`}
                  onClick={() => setPendingAttachments((current) => current.filter((entry) => entry.id !== item.id))}>×</button>
              </li>)}
            </ul> : null}
            <textarea aria-label="发送会话消息" value={draft} ref={textareaRef}
              onChange={(event) => { setDraft(event.target.value); syncMentionQuery(event.target.value, event.target.selectionStart ?? event.target.value.length); }}
              onKeyDown={(event) => {
                if (event.key === "Escape" && mentionQuery !== null) { event.preventDefault(); setMentionQuery(null); return; }
                if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void send(); }
              }}
              placeholder="输入消息，Enter 发送，Shift+Enter 换行；输入 @ 可提及任务、知识库、智能员工" />
            <div className={styles.composerActions}>
              <label className={styles.attachButton} title="添加附件">
                <input type="file" multiple hidden aria-label="上传附件" disabled={uploading || sending}
                  onChange={(event) => { void uploadFiles(event.target.files); event.target.value = ""; }} />
                <Paperclip aria-hidden="true" />
                <span>{uploading ? "上传中…" : "附件"}</span>
              </label>
              <button type="button" className={styles.sendButton} aria-label="发送消息"
                disabled={sending || (!draft.trim() && pendingAttachments.length === 0)}
                onClick={() => void send()}><Send aria-hidden="true" />发送</button>
            </div>
          </div>
        </footer>
        {error ? <div className={styles.error} role="alert">{error}</div> : null}
      </> : <div className={styles.emptyInline}><MessageSquareText aria-hidden="true" /><h2>还没有会话</h2><p>直接选人，或勾选任务创建一个群聊会话。</p><button type="button" onClick={() => setCreateOpen(true)}>新建会话</button></div>}
    </section>
  </div>;
}

/** 会话工作区分组：同一项目的会话归到一起，按最近活动排序。 */
export interface ConversationProjectGroup {
  projectId: string;
  projectName: string;
  conversations: ConversationSummary[];
  /** 该组最近一条消息时间，用于排序。 */
  lastActivityAt: string;
}

/**
 * 按项目把会话分组。
 *
 * 参考工作台习惯：左侧按工作区（项目）折叠，最新活跃的排前面；
 * 没有项目信息的会话归入「未归属项目」，不丢会话。
 */
export function groupConversationsByProject(
  conversations: readonly ConversationSummary[],
): ConversationProjectGroup[] {
  const byProject = new Map<string, ConversationProjectGroup>();
  for (const conversation of conversations) {
    const projectId = conversation.projectId || "";
    const projectName = conversation.projectName || "未归属项目";
    const group = byProject.get(projectId) ?? { projectId, projectName, conversations: [], lastActivityAt: "" };
    group.conversations.push(conversation);
    const at = conversation.lastMessage?.createdAt ?? "";
    if (at > group.lastActivityAt) group.lastActivityAt = at;
    byProject.set(projectId, group);
  }
  const groups = [...byProject.values()];
  for (const group of groups) {
    group.conversations.sort((left, right) => (
      (right.lastMessage?.createdAt ?? "").localeCompare(left.lastMessage?.createdAt ?? "")
    ));
  }
  return groups.sort((left, right) => right.lastActivityAt.localeCompare(left.lastActivityAt));
}
