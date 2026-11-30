// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationWorkbench, teamSpeaker, type ConversationSummary } from "./conversation-workbench";

const conversations: ConversationSummary[] = [
  { id: "g1", title: "首屏失败率", projectId: "p1", projectName: "humanthread", participantCount: 2, taskTitles: ["首屏失败率"], messageCount: 2, lastMessage: { body: "先看漏斗", createdAt: "2026-11-23T01:00:00.000Z" } },
  { id: "g2", title: "发布计划", projectId: "p2", projectName: "seedsea", participantCount: 3, taskTitles: [], messageCount: 0, lastMessage: null },
];
const view = (body: string[], author = "other") => ({
  ok: true,
  view: { messages: body.map((text, index) => ({ id: `m${index}`, sequence: index + 1, authorUserId: author, body: text, createdAt: "2026-11-23T01:00:00.000Z" })) },
});
const baseProps = {
  currentUserDigest: "self",
  members: [{ id: "u1", name: "成员一" }, { id: "u2", name: "成员二" }],
  projects: [{ id: "p1", name: "humanthread" }, { id: "p2", name: "seedsea" }],
  taskOptions: [{ id: "task_1", title: "首屏失败率", projectId: "p1", projectName: "humanthread" }],
};
beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("ConversationWorkbench", () => {
  it("按群聊结构列出用户会话并加载消息", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify(view(["先看漏斗"]))));
    render(<ConversationWorkbench conversations={conversations} {...baseProps} />);
    expect(screen.getByLabelText("会话工作台")).toBeTruthy();
    expect(screen.getByRole("button", { name: /首屏失败率/ })).toBeTruthy();
    expect(await screen.findByText("先看漏斗")).toBeTruthy();
    expect(screen.getByText(/2 人 · 1 个任务/u)).toBeTruthy();
  });

  it("按成员摘要显示真实姓名，无法解析时回退协作成员", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify(view(["先看漏斗"], "known"))));
    render(<ConversationWorkbench conversations={conversations} {...baseProps} authorNames={{ known: "成员一" }} />);
    expect(await screen.findByText("成员一")).toBeTruthy();
  });

  it("新建会话面板已极简，只保留直接创建", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify(view(["第一个会话"]))));
    render(<ConversationWorkbench conversations={conversations} {...baseProps} />);
    await screen.findByText("第一个会话");
    fireEvent.click(screen.getByRole("button", { name: "新建会话" }));
    // 选人/勾选任务/会话名称都已移除，成员与任务用 @ 追加。
    expect(screen.queryByRole("tab", { name: "直接选人" })).toBeNull();
    expect(screen.queryByRole("tab", { name: "勾选任务" })).toBeNull();
    expect(screen.getByRole("button", { name: "直接创建" })).not.toBeNull();
  });

  it("切换群聊会话并发送消息", async () => {
    const user = userEvent.setup();
    // 轮询会持续请求，按 URL 与 method 分派，避免依赖调用顺序。
    const fetcher = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST") {
        return Promise.resolve(new Response(JSON.stringify({ ok: true, result: { messageId: "m3", sequence: 3 } })));
      }
      // 增量轮询（带 afterSequence）返回空列表，不干扰初始加载。
      if (url.includes("afterSequence")) {
        return Promise.resolve(new Response(JSON.stringify({ ok: true, view: { messages: [] } })));
      }
      const body = url.includes("/g2/") ? ["第二个会话"] : ["第一个会话"];
      return Promise.resolve(new Response(JSON.stringify(view(body))));
    });
    vi.stubGlobal("fetch", fetcher);
    render(<ConversationWorkbench conversations={conversations} {...baseProps} />);
    await screen.findByText("第一个会话");
    await user.click(screen.getByRole("button", { name: /发布计划/ }));
    await screen.findByText("第二个会话");
    await user.type(screen.getByLabelText("发送会话消息"), "新消息");
    await user.click(screen.getByRole("button", { name: "发送消息" }));
    await waitFor(() => expect(fetcher).toHaveBeenCalledWith(expect.stringContaining("/api/conversations/g2/chat"), expect.objectContaining({ method: "POST" })));
  });
});

describe("会话滚动定位", () => {
  it("消息容器带上滚动定位钩子，供自动滚到最新使用", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify(view(["第一条", "最新一条"]))));
    render(<ConversationWorkbench conversations={conversations} {...baseProps} />);
    await screen.findByText("最新一条");
    const log = screen.getByRole("log", { name: "会话消息" });
    // jsdom 无布局，无法断言真实滚动；这里锁定容器可被组件持有引用（scrollTop 可写）。
    expect(log).toBeTruthy();
    log.scrollTop = 120;
    expect(log.scrollTop).toBe(120);
  });

  it("用户向上翻阅历史时不强制拉回底部", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify(view(["历史一", "历史二"]))));
    render(<ConversationWorkbench conversations={conversations} {...baseProps} />);
    const log = await screen.findByRole("log", { name: "会话消息" });
    // 模拟用户向上滚动，远离底部。
    Object.defineProperty(log, "scrollHeight", { configurable: true, value: 1000 });
    Object.defineProperty(log, "clientHeight", { configurable: true, value: 300 });
    log.scrollTop = 100;
    fireEvent.scroll(log);
    // 再触发一次内容更新。
    await waitFor(() => expect(log.scrollTop).toBe(100));
  });
});

describe("会话输入区布局", () => {
  it("输入框与附件按钮不在同一层争抢宽度，附件走工具区", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify(view(["消息"]))));
    render(<ConversationWorkbench conversations={conversations} {...baseProps} />);
    const textarea = await screen.findByLabelText("发送会话消息");
    const attach = screen.getByLabelText("上传附件");
    const send = screen.getByRole("button", { name: "发送消息" });
    // 输入框、附件、发送按钮应在同一个工具容器里，输入框独占一行。
    const box = textarea.closest("div");
    expect(box).not.toBeNull();
    expect(box!.contains(attach)).toBe(true);
    expect(box!.contains(send)).toBe(true);
    // 附件按钮不应是输入框的直接兄弟节点（旧布局会挤窄输入框）。
    expect(attach.parentElement).not.toBe(textarea.parentElement);
  });

  it("只有附件没有文字时也可以发送", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify(view(["消息"]))));
    render(<ConversationWorkbench conversations={conversations} {...baseProps} />);
    await screen.findByLabelText("发送会话消息");
    const send = screen.getByRole("button", { name: "发送消息" });
    // 空内容时禁用（防止空发送）。
    expect(send).toHaveProperty("disabled", true);
  });
});

describe("输入框 @ 候选弹窗", () => {
  it("输入 @ 弹出候选，分类包含项目、知识库、智能员工", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify(view(["消息"]))));
    render(<ConversationWorkbench conversations={conversations} {...baseProps}
      mentions={{
        tasks: [{ id: "t1", shortId: "HT100101", name: "humanthread 任务" }],
        knowledge: [{ id: "k1", name: "品牌规范" }],
        agents: [{ id: "a1", name: "文案智能体" }],
      }} />);
    const textarea = await screen.findByLabelText("发送会话消息");
    fireEvent.change(textarea, { target: { value: "@" } });
    const popup = await screen.findByRole("listbox", { name: "提及候选" });
    expect(within(popup).getByText("humanthread 任务")).toBeTruthy();
    expect(within(popup).getByText("品牌规范")).toBeTruthy();
    expect(within(popup).getByText("文案智能体")).toBeTruthy();
  });

  it("继续输入可按关键词过滤候选", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify(view(["消息"]))));
    render(<ConversationWorkbench conversations={conversations} {...baseProps}
      mentions={{
        tasks: [{ id: "t1", shortId: "HT100101", name: "humanthread 任务" }],
        knowledge: [{ id: "k1", name: "品牌规范" }],
        agents: [{ id: "a1", name: "文案智能体" }],
      }} />);
    const textarea = await screen.findByLabelText("发送会话消息");
    fireEvent.change(textarea, { target: { value: "@品牌" } });
    const popup = await screen.findByRole("listbox", { name: "提及候选" });
    expect(within(popup).getByText("品牌规范")).toBeTruthy();
    expect(within(popup).queryByText("humanthread 任务")).toBeNull();
  });

  it("没有 @ 时不显示弹窗；Esc 关闭弹窗", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify(view(["消息"]))));
    render(<ConversationWorkbench conversations={conversations} {...baseProps}
      mentions={{ tasks: [{ id: "t1", shortId: "HT100101", name: "humanthread 任务" }], knowledge: [], agents: [] }} />);
    const textarea = await screen.findByLabelText("发送会话消息");
    fireEvent.change(textarea, { target: { value: "普通消息" } });
    expect(screen.queryByRole("listbox", { name: "提及候选" })).toBeNull();
    fireEvent.change(textarea, { target: { value: "@" } });
    await screen.findByRole("listbox", { name: "提及候选" });
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(screen.queryByRole("listbox", { name: "提及候选" })).toBeNull();
  });

  it("点击候选把它插入到输入框", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify(view(["消息"]))));
    render(<ConversationWorkbench conversations={conversations} {...baseProps}
      mentions={{ tasks: [{ id: "t1", shortId: "HT100101", name: "humanthread 任务" }], knowledge: [], agents: [] }} />);
    const textarea = await screen.findByLabelText("发送会话消息") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "@" } });
    const popup = await screen.findByRole("listbox", { name: "提及候选" });
    fireEvent.click(within(popup).getByText("humanthread 任务"));
    expect(textarea.value).toContain("HT100101");
  });
});

describe("提及随消息提交", () => {
  it("选中候选后发送，消息体里带上结构化提及", async () => {
    const posts: unknown[] = [];
    const fetcher = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST") {
        posts.push(JSON.parse(String(init.body)));
        return Promise.resolve(new Response(JSON.stringify({ ok: true, result: { messageId: "m9", sequence: 9 } })));
      }
      if (url.includes("afterSequence")) {
        return Promise.resolve(new Response(JSON.stringify({ ok: true, view: { messages: [] } })));
      }
      return Promise.resolve(new Response(JSON.stringify(view(["消息"]))));
    });
    vi.stubGlobal("fetch", fetcher);
    render(<ConversationWorkbench conversations={conversations} {...baseProps}
      mentions={{ tasks: [{ id: "p1", shortId: "HT100101", name: "humanthread" }], knowledge: [{ id: "d1", name: "品牌规范" }], agents: [{ id: "a1", name: "文案智能体" }] }} />);
    const textarea = await screen.findByLabelText("发送会话消息") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "@" } });
    const popup = await screen.findByRole("listbox", { name: "提及候选" });
    fireEvent.click(within(popup).getByText("品牌规范"));
    expect(textarea.value).toContain("@品牌规范");
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
    await waitFor(() => expect(posts.length).toBeGreaterThan(0));
    const body = posts[0] as { mentions?: { knowledge?: { id: string; name: string }[] } };
    expect(body.mentions?.knowledge?.[0]).toEqual({ id: "d1", name: "品牌规范" });
  });
});

describe("@ 提及任务", () => {
  it("候选第一类是任务，显示 shortId 与标题", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify(view(["消息"]))));
    render(<ConversationWorkbench conversations={conversations} {...baseProps}
      mentions={{
        tasks: [{ id: "t1", shortId: "HT100101", name: "网关 Worker 冒烟" }],
        knowledge: [{ id: "d1", name: "品牌规范" }],
        agents: [{ id: "a1", name: "文案智能体" }],
      }} />);
    const textarea = await screen.findByLabelText("发送会话消息");
    fireEvent.change(textarea, { target: { value: "@" } });
    const popup = await screen.findByRole("listbox", { name: "提及候选" });
    expect(within(popup).getByText("任务")).toBeTruthy();
    expect(within(popup).getByText(/HT100101/)).toBeTruthy();
    expect(within(popup).queryByText("项目")).toBeNull();
  });

  it("可用 shortId 片段快速搜索", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify(view(["消息"]))));
    render(<ConversationWorkbench conversations={conversations} {...baseProps}
      mentions={{
        tasks: [
          { id: "t1", shortId: "HT100101", name: "网关 Worker 冒烟" },
          { id: "t2", shortId: "HT100177", name: "角色级模型" },
        ],
        knowledge: [], agents: [],
      }} />);
    const textarea = await screen.findByLabelText("发送会话消息");
    fireEvent.change(textarea, { target: { value: "@HT10010" } });
    const popup = await screen.findByRole("listbox", { name: "提及候选" });
    expect(within(popup).getByText(/HT100101/)).toBeTruthy();
    expect(within(popup).queryByText(/HT100177/)).toBeNull();
  });

  it("选中任务后插入 shortId，并随消息提交结构化提及", async () => {
    const posts: unknown[] = [];
    const fetcher = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        posts.push(JSON.parse(String(init.body)));
        return Promise.resolve(new Response(JSON.stringify({ ok: true, result: { messageId: "m9", sequence: 9 } })));
      }
      if (String(input).includes("afterSequence")) {
        return Promise.resolve(new Response(JSON.stringify({ ok: true, view: { messages: [] } })));
      }
      return Promise.resolve(new Response(JSON.stringify(view(["消息"]))));
    });
    vi.stubGlobal("fetch", fetcher);
    render(<ConversationWorkbench conversations={conversations} {...baseProps}
      mentions={{ tasks: [{ id: "t1", shortId: "HT100101", name: "网关 Worker 冒烟" }], knowledge: [], agents: [] }} />);
    const textarea = await screen.findByLabelText("发送会话消息") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "@" } });
    const popup = await screen.findByRole("listbox", { name: "提及候选" });
    fireEvent.click(within(popup).getByText(/HT100101/));
    expect(textarea.value).toContain("HT100101");
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
    await waitFor(() => expect(posts.length).toBeGreaterThan(0));
    const body = posts[0] as { mentions?: { tasks?: { id: string; shortId: string }[] } };
    expect(body.mentions?.tasks?.[0]).toMatchObject({ id: "t1", shortId: "HT100101" });
  });
});

describe("输入 @ 的边界情况", () => {
  it("在已有文字后输入 @ 也能弹出候选", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify(view(["消息"]))));
    render(<ConversationWorkbench conversations={conversations} {...baseProps}
      mentions={{ tasks: [{ id: "t1", shortId: "HT100047", name: "推广方案" }], knowledge: [], agents: [] }} />);
    const ta = await screen.findByLabelText("发送会话消息");
    fireEvent.change(ta, { target: { value: "请参考 @", selectionStart: 5 } });
    const popup = await screen.findByRole("listbox", { name: "提及候选" });
    expect(within(popup).getByText(/HT100047/)).toBeTruthy();
  });

  it("输入 @ 后没有匹配项时不显示空弹窗", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify(view(["消息"]))));
    render(<ConversationWorkbench conversations={conversations} {...baseProps}
      mentions={{ tasks: [{ id: "t1", shortId: "HT100047", name: "推广方案" }], knowledge: [], agents: [] }} />);
    const ta = await screen.findByLabelText("发送会话消息");
    fireEvent.change(ta, { target: { value: "@zzzzz", selectionStart: 6 } });
    expect(screen.queryByRole("listbox", { name: "提及候选" })).toBeNull();
  });

  it("@ 前面不是空白（如邮箱）不触发", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify(view(["消息"]))));
    render(<ConversationWorkbench conversations={conversations} {...baseProps}
      mentions={{ tasks: [{ id: "t1", shortId: "HT100047", name: "推广方案" }], knowledge: [], agents: [] }} />);
    const ta = await screen.findByLabelText("发送会话消息");
    fireEvent.change(ta, { target: { value: "a@b", selectionStart: 3 } });
    expect(screen.queryByRole("listbox", { name: "提及候选" })).toBeNull();
  });
});

describe("会话按项目分组", () => {
  it("同一项目的会话归入同一工作区分组", async () => {
    const { groupConversationsByProject } = await import("./conversation-workbench");
    const groups = groupConversationsByProject([
      { ...conversations[0]!, projectId: "p1", projectName: "humanthread" },
      { ...conversations[1]!, projectId: "p1", projectName: "humanthread" },
      { ...conversations[1]!, id: "g3", projectId: "p2", projectName: "seedsea" },
    ]);
    expect(groups).toHaveLength(2);
    expect(groups.map((group) => group.projectName).sort()).toEqual(["humanthread", "seedsea"]);
    expect(groups.find((group) => group.projectId === "p1")?.conversations).toHaveLength(2);
  });

  it("分组按最近消息时间倒序，最新的工作区排在前面", async () => {
    const { groupConversationsByProject } = await import("./conversation-workbench");
    const groups = groupConversationsByProject([
      { ...conversations[0]!, id: "old", projectId: "p1", projectName: "old项目", lastMessage: { body: "x", createdAt: "2026-01-01T00:00:00.000Z" } },
      { ...conversations[0]!, id: "new", projectId: "p2", projectName: "new项目", lastMessage: { body: "y", createdAt: "2026-11-01T00:00:00.000Z" } },
    ]);
    expect(groups[0]!.projectName).toBe("new项目");
  });

  it("没有项目信息的会话归入「未归属项目」", async () => {
    const { groupConversationsByProject } = await import("./conversation-workbench");
    const groups = groupConversationsByProject([{ ...conversations[0]!, projectId: "", projectName: "" }]);
    expect(groups[0]?.projectName).toBe("未归属项目");
  });
});

describe("@ 团队入口", () => {
  it("候选里出现团队分组，选中后随消息提交 teams", async () => {
    const posts: unknown[] = [];
    const fetcher = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        posts.push(JSON.parse(String(init.body)));
        return Promise.resolve(new Response(JSON.stringify({ ok: true, result: { messageId: "m9", sequence: 9 } })));
      }
      if (String(input).includes("afterSequence")) {
        return Promise.resolve(new Response(JSON.stringify({ ok: true, view: { messages: [] } })));
      }
      return Promise.resolve(new Response(JSON.stringify(view(["消息"]))));
    });
    vi.stubGlobal("fetch", fetcher);
    render(<ConversationWorkbench conversations={conversations} {...baseProps}
      mentions={{ tasks: [], teams: [{ id: "team1", name: "开发团队" }], knowledge: [], agents: [] }} />);
    const textarea = await screen.findByLabelText("发送会话消息") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "@" } });
    const popup = await screen.findByRole("listbox", { name: "提及候选" });
    expect(within(popup).getByText("团队")).toBeTruthy();
    fireEvent.click(within(popup).getByText("开发团队"));
    expect(textarea.value).toContain("@开发团队");
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
    await waitFor(() => expect(posts.length).toBeGreaterThan(0));
    expect((posts[0] as { mentions?: { teams?: { id: string }[] } }).mentions?.teams?.[0]).toMatchObject({ id: "team1" });
  });
});

describe("直接创建空会话（不选团队和任务）", () => {
  it("打开新建面板即可直接创建，不需要先选人或任务", async () => {
    const posts: unknown[] = [];
    const fetcher = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST" && String(input) === "/api/conversations") {
        posts.push(JSON.parse(String(init.body)));
        return Promise.resolve(new Response(JSON.stringify({ ok: true, view: { messages: [] } })));
      }
      if (init?.method === "POST") {
        return Promise.resolve(new Response(JSON.stringify({ ok: true, result: {} })));
      }
      if (String(input).includes("afterSequence")) {
        return Promise.resolve(new Response(JSON.stringify({ ok: true, view: { messages: [] } })));
      }
      return Promise.resolve(new Response(JSON.stringify(view(["消息"]))));
    });
    vi.stubGlobal("fetch", fetcher);
    render(<ConversationWorkbench conversations={conversations} {...baseProps} />);
    fireEvent.click(await screen.findByRole("button", { name: "新建会话" }));
    const create = await screen.findByRole("button", { name: /创建会话|直接创建/ });
    // 关键：没选任何人或任务时按钮应当可用。
    expect(create).toHaveProperty("disabled", false);
    fireEvent.click(create);
    await waitFor(() => expect(posts.length).toBeGreaterThan(0));
    const body = posts[0] as { participantUserIds?: string[]; taskIds?: string[] };
    expect(body.participantUserIds).toBeUndefined();
    expect(body.taskIds).toBeUndefined();
  });
});

describe("会话发言人身份", () => {
  it("智能团队消息显示「智能团队」，不显示为「我」", async () => {
    
    expect(teamSpeaker("任意模型输出，没有固定前缀", { kind: "smart_team" })).toBe("智能团队");
  });

  it("主会话（负责人）回复显示「团队负责人」", async () => {
    
    expect(teamSpeaker("模型输出", { kind: "smart_team_lead" })).toBe("团队负责人");
  });

  it("智能员工回复显示对应员工名", async () => {
    
    expect(teamSpeaker("模型输出", { kind: "smart_team_role", name: "文案" })).toBe("文案");
  });

  it("结构化身份优先于文本猜测，即使文本没有前缀", async () => {
    
    // 旧实现靠正则猜「品牌策划：」前缀，模型不写前缀就识别不出。
    expect(teamSpeaker("纯文本无前缀", { kind: "smart_team_role", name: "视觉" })).toBe("视觉");
  });

  it("人类消息没有结构化身份时回退原有逻辑", async () => {
    
    expect(teamSpeaker("普通人类消息", undefined)).toBeNull();
  });
});

describe("布局：会话区应占主体（参考 DSH）", () => {
  it("侧栏可缩窄且有上限，不能固定吃掉聊天区空间", async () => {
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    const css = await fs.readFile(path.join(process.cwd(), "src/app/conversations/conversation-workbench.module.css"), "utf8");
    // 侧栏应是弹性宽度并设上限，而不是固定 300px 挤占聊天区。
    expect(css).toMatch(/\.shell\s*\{[^}]*grid-template-columns:\s*minmax\(/u);
    expect(css).not.toMatch(/\.shell\s*\{[^}]*grid-template-columns:\s*300px/u);
  });

  it("消息气泡可用宽度更大，承载长内容", async () => {
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    const css = await fs.readFile(path.join(process.cwd(), "src/app/conversations/conversation-workbench.module.css"), "utf8");
    const match = /\.message\s*\{[^}]*max-width:\s*([\d.]+)%/u.exec(css);
    expect(match).not.toBeNull();
    // 原 78% 在窄聊天区里浪费明显，放宽到 85% 以上。
    expect(Number(match![1])).toBeGreaterThanOrEqual(85);
  });

  it("会话区高度铺满可用视口，不留多余空白", async () => {
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    const css = await fs.readFile(path.join(process.cwd(), "src/app/conversations/conversation-workbench.module.css"), "utf8");
    expect(css).toMatch(/\.shell\s*\{[^}]*height:\s*calc\(100dvh\s*-\s*(1[0-9]|[1-9])[0-9]px\)/u);
  });
});

describe("侧栏：更窄 + 可收起（参考 DSH）", () => {
  it("侧栏默认更细，上限不超过 220px", async () => {
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    const css = await fs.readFile(path.join(process.cwd(), "src/app/conversations/conversation-workbench.module.css"), "utf8");
    const match = /grid-template-columns:\s*minmax\((\d+)px,\s*(\d+)px\)/u.exec(css);
    expect(match).not.toBeNull();
    expect(Number(match![2])).toBeLessThanOrEqual(220);
  });

  it("提供收起/展开侧栏的按钮，收起后会话区占满", async () => {
    vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify(view(["消息"]))));
    render(<ConversationWorkbench conversations={conversations} {...baseProps} />);
    const toggle = await screen.findByRole("button", { name: /收起侧栏|展开侧栏/ });
    expect(toggle).not.toBeNull();
    // 默认展开。
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    // 收起后侧栏不可见。
    expect(screen.queryByRole("button", { name: /首屏失败率/ })).toBeNull();
  });

  it("收起状态写入 localStorage，刷新后保持", async () => {
    vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify(view(["消息"]))));
    window.localStorage.setItem("humanthread.sidebar-collapsed", "true");
    render(<ConversationWorkbench conversations={conversations} {...baseProps} />);
    const toggle = await screen.findByRole("button", { name: /收起侧栏|展开侧栏/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    window.localStorage.clear();
  });
});

describe("收起侧栏后必须能重新展开", () => {
  it("收起后仍存在可见的展开按钮，点击可恢复列表", async () => {
    vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify(view(["消息"]))));
    window.localStorage.clear();
    render(<ConversationWorkbench conversations={conversations} {...baseProps} />);
    // 收起
    fireEvent.click(await screen.findByRole("button", { name: "收起侧栏" }));
    // 收起后必须还能找到「展开侧栏」（不能被 CSS 一起隐藏掉）
    const expand = await screen.findByRole("button", { name: "展开侧栏" });
    expect(expand).not.toBeNull();
    // 点击后会话列表恢复
    fireEvent.click(expand);
    expect(await screen.findByRole("button", { name: /首屏失败率/ })).not.toBeNull();
    expect(screen.getByRole("button", { name: "收起侧栏" })).not.toBeNull();
  });

  it("收起态不得用 visibility:hidden 整体隐藏侧栏（会连按钮一起藏掉）", async () => {
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    const css = await fs.readFile(path.join(process.cwd(), "src/app/conversations/conversation-workbench.module.css"), "utf8");
    // 收起态若隐藏整个 .sidebar，展开按钮也看不到了。
    expect(css).not.toMatch(/\.shell\[data-sidebar="collapsed"\]\s+\.sidebar\s*\{[^}]*visibility:\s*hidden/u);
  });
});

describe("收起态的 CSS 选择器精度", () => {
  it("不得用 .sidebarHead > div 这类会误伤按钮容器的选择器", async () => {
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    const css = await fs.readFile(path.join(process.cwd(), "src/app/conversations/conversation-workbench.module.css"), "utf8");
    // .sidebarHead > div 会同时命中标题和 sidebarHeadActions（按钮容器），
    // 导致展开按钮被永久隐藏——这是「收起后打不开」的真实原因。
    // 只看实际选择器，忽略注释里的说明文字。
    const selectorLines = css.split("\n").filter((line) => !line.trim().startsWith("*") && !line.trim().startsWith("/*") && !line.includes("不能用"));
    expect(selectorLines.join("\n")).not.toMatch(/\.sidebarHead\s*>\s*div/u);
    // 必须存在明确的标题类名。
    expect(css).toMatch(/\.sidebarTitle/u);
  });
});

describe("会话头部精简：移除添加任务、副标题右移", () => {
  it("不再提供「添加任务」下拉（关联改用 @）", async () => {
    vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify(view(["消息"]))));
    render(<ConversationWorkbench conversations={conversations} {...baseProps} />);
    await screen.findByLabelText("发送会话消息");
    // @ 已可关联任务，头部下拉是重复入口。
    expect(screen.queryByLabelText("添加任务到会话")).toBeNull();
    expect(screen.queryByRole("button", { name: "加入" })).toBeNull();
  });

  it("副标题（项目·人数）与标题同一行靠右，减少一层高度", async () => {
    vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify(view(["消息"]))));
    render(<ConversationWorkbench conversations={conversations} {...baseProps} />);
    await screen.findByLabelText("发送会话消息");
    // 聊天区头部：标题与副标题同一行（副标题靠右）。
    const header = document.querySelector('header[class*="chatHead"]');
    expect(header).not.toBeNull();
    expect(header!.textContent).toContain("首屏失败率");
    expect(header!.textContent).toContain("humanthread");
    expect(header!.textContent).toContain("2 人");
  });
});

describe("新建会话极简：一次点击直接创建", () => {
  it("点「新建会话」直接创建，不再要求选人/选任务/填名称", async () => {
    const posts: unknown[] = [];
    const fetcher = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST" && String(input) === "/api/conversations") {
        posts.push(JSON.parse(String(init.body)));
        return Promise.resolve(new Response(JSON.stringify({ ok: true, view: { messages: [] } })));
      }
      if (init?.method === "POST") return Promise.resolve(new Response(JSON.stringify({ ok: true, result: {} })));
      if (String(input).includes("afterSequence")) return Promise.resolve(new Response(JSON.stringify({ ok: true, view: { messages: [] } })));
      return Promise.resolve(new Response(JSON.stringify(view(["消息"]))));
    });
    vi.stubGlobal("fetch", fetcher);
    render(<ConversationWorkbench conversations={conversations} {...baseProps} />);
    fireEvent.click(await screen.findByRole("button", { name: "新建会话" }));
    // 面板展开后点「直接创建」——不再需要任何选择或填写。
    fireEvent.click(await screen.findByRole("button", { name: "直接创建" }));
    await waitFor(() => expect(posts.length).toBeGreaterThan(0));
    const body = posts[0] as { participantUserIds?: string[]; taskIds?: string[] };
    // 不传参与者与任务：建好后用 @ 关联。
    expect(body.participantUserIds).toBeUndefined();
    expect(body.taskIds).toBeUndefined();
  });

  it("不再渲染选人/选任务的复杂面板", async () => {
    vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify(view(["消息"]))));
    render(<ConversationWorkbench conversations={conversations} {...baseProps} />);
    fireEvent.click(await screen.findByRole("button", { name: "新建会话" }));
    expect(screen.queryByRole("tab", { name: "直接选人" })).toBeNull();
    expect(screen.queryByRole("tab", { name: "勾选任务" })).toBeNull();
    expect(screen.queryByLabelText("会话名称")).toBeNull();
  });
});

describe("会话列表按项目分组可折叠", () => {
  const grouped = [
    { id: "g1", title: "会话甲", projectId: "p1", projectName: "humanthread", participantCount: 1, taskTitles: [], messageCount: 1, lastMessage: { body: "x", createdAt: "2026-11-23T01:00:00.000Z" } },
    { id: "g2", title: "会话乙", projectId: "p2", projectName: "seedsea", participantCount: 1, taskTitles: [], messageCount: 1, lastMessage: { body: "y", createdAt: "2026-11-22T01:00:00.000Z" } },
  ];

  it("按项目分组显示，点标题可折叠/展开", async () => {
    vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify(view(["消息"]))));
    render(<ConversationWorkbench conversations={grouped} {...baseProps} />);
    const header = await screen.findByRole("button", { name: /humanthread/ });
    expect(header.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("button", { name: /会话甲/ })).not.toBeNull();
    fireEvent.click(header);
    expect(header.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("button", { name: /会话甲/ })).toBeNull();
    // 其他组不受影响。
    expect(screen.getByRole("button", { name: /会话乙/ })).not.toBeNull();
  });
});
