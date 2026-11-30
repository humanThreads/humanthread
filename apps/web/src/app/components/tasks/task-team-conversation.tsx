"use client";

import { useEffect, useState } from "react";

interface TaskChatMessage {
  id: string;
  sequence: number;
  body: string;
  authorUserId: string;
  createdAt: string;
}

interface TaskChatView {
  roomId: string;
  conversationId?: string;
  messages: TaskChatMessage[];
  mentions?: Array<{ messageId: string; sequence: number; body: string }>;
}

function speakerFor(body: string): string {
  const bracket = /^【([^】]{1,12})】/u.exec(body.trim());
  if (bracket?.[1]) return bracket[1];
  const role = /^(品牌策划|文案|视觉|公关审核|品牌负责人|团队负责人|智能团队)[：:]/u.exec(body.trim());
  if (role?.[1]) return role[1];
  if (body.trim().startsWith("任务已派发给")) return "智能团队";
  return "团队消息";
}

export function TaskTeamConversation({ taskId }: { taskId: string }) {
  const [view, setView] = useState<TaskChatView | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const response = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/chat`, { headers: { accept: "application/json" } });
        const body = await response.json() as { ok?: boolean; view?: TaskChatView; error?: string };
        if (!response.ok || !body.ok || !body.view) throw new Error(body.error ?? "团队会话暂不可用");
        if (!cancelled) { setView(body.view); setError(null); }
      } catch (caught) {
        if (!cancelled) setError(caught instanceof Error ? caught.message : "团队会话暂不可用");
      }
    };
    void load();
    const timer = window.setInterval(() => { void load(); }, 10_000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [taskId]);

  return (
    <section aria-label="团队会话" className="border-t border-[#dde4ee] pt-4">
      <header className="mb-3 flex items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-[#17233a]">团队会话</h2>
          <p className="mt-1 text-xs text-[#5d6b83]">智能团队派发、执行结果和角色跟进会自动写入这里。</p>
        </div>
        <div className="flex items-center gap-3">
          {view?.conversationId ? <a href={`/conversations/${encodeURIComponent(view.conversationId)}`} className="text-xs font-medium text-[#0969da] hover:underline">打开群会话</a> : null}
          {view ? <span className="text-xs text-[#5d6b83]">{view.messages.length} 条消息</span> : null}
        </div>
      </header>
      {view?.mentions?.length ? <p role="status" className="mb-2 rounded-md border border-[#f3e2b8] bg-[#fffaf0] px-3 py-2 text-xs text-[#7a5a12]">有 {view.mentions.length} 条消息提到了你。</p> : null}
      {error ? <p role="alert" className="rounded-md border border-[#ffd8d2] bg-[#fff5f3] px-3 py-2 text-xs text-[#cf222e]">{error}</p> : null}
      {!error && !view ? <p className="text-xs text-[#5d6b83]">正在加载团队会话…</p> : null}
      {view && view.messages.length === 0 ? <p className="text-xs text-[#5d6b83]">还没有团队消息。派发任务后，团队汇总和角色汇报会出现在这里。</p> : null}
      {view && view.messages.length > 0 ? (
        <ol className="grid max-h-[520px] gap-2 overflow-y-auto pr-1">
          {view.messages.map((message) => (
            <li key={message.id} className="rounded-md border border-[#dde4ee] bg-white px-3 py-2">
              <div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-[#6b7c8f]">
                <span>{speakerFor(message.body)}</span>
                <span>#{message.sequence}</span>
              </div>
              <p className="whitespace-pre-wrap text-sm leading-6 text-[#17233a]">{message.body}</p>
            </li>
          ))}
        </ol>
      ) : null}
    </section>
  );
}
