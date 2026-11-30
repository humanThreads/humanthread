"use client";

import { MessageSquarePlus, Send } from "lucide-react";
import { useEffect, useState } from "react";

interface MilestoneChatView {
  roomId: string;
  unreadCount: number;
  messages: Array<{ id: string; body: string; authorUserId: string; sequence: number }>;
}
export function MilestoneChatPanel({ milestoneId }: { milestoneId: string }) {
  const [view, setView] = useState<MilestoneChatView | null>(null);
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    void fetch(`/api/milestones/${encodeURIComponent(milestoneId)}/chat`, { headers: { accept: "application/json" } })
      .then(async (response) => {
        const body = await response.json() as { ok?: boolean; view?: MilestoneChatView; error?: string };
        if (!response.ok || body.ok !== true || !body.view) throw new Error(body.error ?? "里程碑聊天加载失败");
        if (active) setView(body.view);
      })
      .catch((error: unknown) => { if (active) setMessage(error instanceof Error ? error.message : "里程碑聊天加载失败"); });
    return () => { active = false; };
  }, [milestoneId]);
  async function send() {
    const body = draft.trim();
    if (!body || pending) return;
    setPending(true); setMessage(null);
    try {
      const response = await fetch(`/api/milestones/${encodeURIComponent(milestoneId)}/chat`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ clientMessageId: crypto.randomUUID(), body }),
      });
      const payload = await response.json() as { ok?: boolean; result?: { messageId: string; sequence: number }; error?: string };
      if (!response.ok || payload.ok !== true || !payload.result) throw new Error(payload.error ?? "里程碑消息发送失败");
      setMessage("里程碑消息已发送");
      setDraft("");
    } catch (error) { setMessage(error instanceof Error ? error.message : "里程碑消息发送失败"); }
    finally { setPending(false); }
  }
  return <section aria-label="里程碑聊天室" className="dashboard-detail-section">
    <header><strong>里程碑聊天室</strong>{view ? <small>{view.unreadCount} 条未读</small> : null}</header>
    <div className="dashboard-detail-list">{(view?.messages ?? []).map((item) => <article key={item.id} className="has-icon"><MessageSquarePlus aria-hidden="true" /><span><strong>{item.authorUserId}</strong><p>{item.body}</p></span></article>)}</div>
    <div className="dashboard-detail-compose">
      <textarea aria-label="里程碑消息" value={draft} onChange={(event) => setDraft(event.target.value)} placeholder="同步跨任务依赖、风险或共同决定" />
      <button type="button" aria-label="发送里程碑消息" disabled={pending || !draft.trim()} onClick={() => void send()} className="dashboard-primary-button"><Send size={14} />发送</button>
    </div>
    {message ? <div role="alert" className="dashboard-detail-message">{message}</div> : null}
  </section>;
}
