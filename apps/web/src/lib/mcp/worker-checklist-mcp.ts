import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { loopChecklistStatusSchema, RUNTIME_CHECKLIST_PROTOCOL_PROMPT } from "@humanthread/shared";

type LinuxWorkerChecklistBinding = {
  agentRunId: string;
  poolId: string;
  sessionId: string;
};

type LocalWorkerChecklistBinding = {
  agentRunId: string;
  workerId: string;
  deviceId: string;
  leaseGeneration: number;
};

export type WorkerChecklistMcpBinding = LinuxWorkerChecklistBinding | LocalWorkerChecklistBinding;

type ChecklistDependencies = {
  writeChecklist(input: WorkerChecklistMcpBinding & {
    operation: "create" | "update";
    payload: Record<string, unknown>;
  }): Promise<{ acceptedThroughSequence: number }>;
  /**
   * Opens the single runtime intervention for the Attempt bound to this MCP
   * session. The Agent decides when it is actually blocked; the platform
   * resolves the Attempt from the authenticated lease rather than trusting any
   * identity the model supplies.
   */
  requestIntervention?(input: WorkerChecklistMcpBinding & {
    commandId: string;
    reason: string;
    evidence?: unknown;
    suggestedRoute?: string;
    pages?: Array<{ fileName: string; html: string }>;
  }): Promise<{ interactionId: string; status: string; loopRunId: string }>;
  /**
   * Reads back the intervention opened for this Attempt so a resumed stage can
   * learn what the human decided instead of asking the same question again.
   */
  readIntervention?(input: WorkerChecklistMcpBinding): Promise<{
    interactionId: string | null;
    status: string | null;
    decision: unknown;
    messages: unknown[];
  }>;
  /**
   * Opens one Worker-hosted HTML page interaction for the leased Attempt. The
   * page body stays on the Worker; the platform only returns the official
   * project-scoped URL.
   */
  openPageInteraction?(input: WorkerChecklistMcpBinding & {
    commandId: string;
    title: string;
    entryPath: string;
  }): Promise<{ interactionId: string; publicPath: string; url: string; status: string }>;
  /**
   * Waits until the human submission reaches this TUI. It must not create a
   * second Attempt or a new provider thread.
   */
  awaitPageInteraction?(input: WorkerChecklistMcpBinding): Promise<{
    submissionId: string | null;
    interactionId: string;
    status: "pending" | "running" | "duplicate";
    answers: Record<string, unknown>;
    body: string;
    receipt?: {actorUserId: string; submittedAt: string; submissionDigest: string};
  }>;
  /** Confirms the TUI accepted the callback, which restores the Attempt. */
  acknowledgePageCallback?(input: WorkerChecklistMcpBinding & {
    interactionId: string;
    submissionId: string;
    leaseGeneration: number;
  }): Promise<{ status: string; loopRunId: string; loopNodeRunId: string }>;
  /**
   * Reads the answer a human already submitted for this node before the
   * previous Attempt died, so the stage continues instead of asking again.
   */
  readPageAnswer?(input: WorkerChecklistMcpBinding): Promise<{
    status: "none" | "available";
    interactionId?: string;
    submissionId?: string;
    answers?: Record<string, unknown>;
    body?: string;
    receipt?: {actorUserId: string; submittedAt: string; submissionDigest: string};
    submittedAt?: string;
    consumedByAttemptKey?: string | null;
  }>;
};

/** Error codes the page opening path is allowed to surface, with safe copy. */
const PAGE_INTERACTION_FAILURE_CODES = {
  tui_page_conflict: "同一个页面正在被另一次打开占用，请重试或改用新的交互。",
  tui_page_identity_conflict: "该页面身份已被占用，无法为当前节点复用。",
  stale_lease: "当前执行的租约已失效，页面无法打开。",
  tui_page_unavailable: "页面暂时无法打开。",
} as const;

function pageInteractionFailure(error: unknown): Record<string, unknown> {
  const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
  const errorCode = code in PAGE_INTERACTION_FAILURE_CODES
    ? code as keyof typeof PAGE_INTERACTION_FAILURE_CODES
    : "tui_page_unavailable";
  // 只回结构化错误码与固定文案：原始消息可能包含内部标识或连接信息。
  return { ok: false, errorCode, message: PAGE_INTERACTION_FAILURE_CODES[errorCode] };
}

function toolResult(data: Record<string, unknown>, options: { isError?: boolean } = {}) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
    structuredContent: data,
    ...(options.isError === true ? { isError: true } : {}),
  };
}

/**
 * `reason` is nullable as well as optional: the runtime protocol's own example
 * emits `"reason": null` for items that have no reason, and rejecting that made
 * create_runtime_checklist fail inside the real TUI.
 */
const optionalReason = z.string().trim().min(1).max(4_000).nullish().transform((value) => value ?? undefined);

const itemSchema = z.object({
  id: z.string().trim().min(1).max(128),
  title: z.string().trim().min(1).max(512),
  status: loopChecklistStatusSchema,
  reason: optionalReason,
  evidenceRefs: z.array(z.string().trim().min(1).max(1_024)).max(100).default([]),
}).strict().superRefine((item, context) => {
  if ((item.status === "failed" || item.status === "skipped") && !item.reason) {
    context.addIssue({ code: "custom", message: "Failed and skipped checklist items require a reason", path: ["reason"] });
  }
});

export function createWorkerChecklistMcpServer(input: WorkerChecklistMcpBinding & {
  dependencies: ChecklistDependencies;
}) {
  const server = new McpServer({ name: "humanthread-worker-checklist", version: "1.0.0" });
  const { dependencies, ...binding } = input;

  // Codex probes resources/list during MCP startup. Register the protocol as
  // a read-only resource so that discovery succeeds instead of returning
  // JSON-RPC -32601 before the checklist tools are usable.
  server.registerResource(
    "execution_protocol",
    "humanthread://worker-checklist/protocol",
    { description: "HumanThread Worker execution checklist protocol", mimeType: "text/plain" },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/plain", text: RUNTIME_CHECKLIST_PROTOCOL_PROMPT }] }),
  );

  server.registerTool("create_runtime_checklist", {
    description: "Create the concrete execution checklist for the current leased Loop node. Call once before completing the node.",
    inputSchema: { checklist: z.array(itemSchema).min(1).max(128) },
  }, async (arguments_) => toolResult(await dependencies.writeChecklist({
    ...binding,
    operation: "create",
    payload: { checklist: arguments_.checklist },
  })));

  server.registerTool("update_runtime_checklist", {
    description: "Update one item in the current leased Loop node checklist as work progresses.",
    inputSchema: {
      itemId: z.string().trim().min(1).max(128),
      status: loopChecklistStatusSchema,
      reason: optionalReason,
      evidenceRefs: z.array(z.string().trim().min(1).max(1_024)).max(100).default([]),
    },
  }, async (arguments_) => {
    if ((arguments_.status === "failed" || arguments_.status === "skipped") && !arguments_.reason) {
      throw new Error("Failed and skipped checklist updates require a reason");
    }
    return toolResult(await dependencies.writeChecklist({
      ...binding,
      operation: "update",
      payload: arguments_,
    }));
  });

  // A stage Agent is the only actor that knows when it is genuinely blocked
  // (missing upstream output, an ambiguous requirement, a decision only a
  // human can make). Exposing this here lets it ask instead of finishing the
  // turn with prose that the platform would otherwise treat as success.
  server.registerTool("request_workflow_intervention", {
    description: "Ask a human to resolve a blocker for the current Loop stage. The stage stops and waits until the human answers. Attach rendered HTML pages when the human needs to read a document or review page.",
    inputSchema: {
      commandId: z.string().trim().min(1).max(128),
      reason: z.string().trim().min(1).max(20_000),
      evidence: z.unknown().optional(),
      suggestedRoute: z.string().trim().regex(/^[A-Za-z0-9_-]{1,96}$/u).optional(),
      // Pages are carried inline and served from a short-lived proxy. They are
      // deliberately not platform artifacts, so the Agent must not rely on a
      // repository path being readable after the interaction ends.
      pages: z.array(z.object({
        fileName: z.string().trim().min(1).max(191),
        html: z.string().min(1).max(524_288),
      }).strict()).max(4).optional(),
    },
  }, async (arguments_) => {
    if (!dependencies.requestIntervention) {
      throw new Error("Runtime intervention is unavailable for this Worker session");
    }
    return toolResult(await dependencies.requestIntervention({
      ...binding,
      commandId: arguments_.commandId,
      reason: arguments_.reason,
      ...(arguments_.evidence === undefined ? {} : { evidence: arguments_.evidence }),
      ...(arguments_.suggestedRoute === undefined ? {} : { suggestedRoute: arguments_.suggestedRoute }),
      ...(arguments_.pages === undefined ? {} : { pages: arguments_.pages }),
    }));
  });

  server.registerTool("get_workflow_intervention", {
    description: "Read the human decision and discussion for the current Loop stage after it resumes.",
    inputSchema: {},
  }, async () => {
    if (!dependencies.readIntervention) {
      throw new Error("Runtime intervention is unavailable for this Worker session");
    }
    return toolResult(await dependencies.readIntervention({ ...binding }));
  });

  server.registerTool("open_tui_page_interaction", {
    description: "Open a human page interaction for the current Loop stage. The Worker hosts the HTML page. Show the returned absolute url to the project member in your next message before waiting; it is the only way for them to reach the page. When the result has `ok: false`, the page did not open: never end the turn as if it did; retry or fail the node explicitly with the reported errorCode.",
    inputSchema: {
      commandId: z.string().trim().min(1).max(128),
      title: z.string().trim().min(1).max(191),
      entryPath: z.string().trim().min(1).max(512),
    },
  }, async (arguments_) => {
    if (!dependencies.openPageInteraction) {
      throw new Error("TUI page interaction is unavailable for this Worker session");
    }
    // 打开失败必须以结构化结果结束，不能让原始持久化异常冒到模型那里：
    // 否则模型会把堆栈转述成正文里的「被阻塞」，而节点按成功收尾。
    try {
      return toolResult({
        ok: true,
        ...await dependencies.openPageInteraction({
          ...binding,
          commandId: arguments_.commandId,
          title: arguments_.title,
          entryPath: arguments_.entryPath,
        }),
      });
    } catch (error) {
      // isError 让模型与平台都把这次调用当作失败：工具描述与执行协议都要求
      // `ok:false` 时不得按成功收尾节点。
      return toolResult(pageInteractionFailure(error), { isError: true });
    }
  });

  server.registerTool("await_tui_page_interaction", {
    description: "Wait until the project member submits the Worker-hosted page, then return the member's answers. The current Attempt stays alive and the platform never times the wait out. If the result status is `pending`, call this tool again immediately and repeat until it returns `running`; never end the turn while the result is pending.",
    inputSchema: {},
  }, async () => {
    if (!dependencies.awaitPageInteraction) {
      throw new Error("TUI page interaction is unavailable for this Worker session");
    }
    return toolResult(await dependencies.awaitPageInteraction({ ...binding }));
  });

  // 重跑出来的 Attempt 不该重复问同一个问题：这一步让人已经给出的答案在
  // Agent 手上可读，status 为 none 表示这个节点从来没有待继承的答案。
  server.registerTool("get_tui_page_answer", {
    description: "Read the answer a human already submitted for this stage. When status is `available`, continue from that answer and never open the same decision again.",
    inputSchema: {},
  }, async () => {
    if (!dependencies.readPageAnswer) {
      throw new Error("TUI page answer is unavailable for this Worker session");
    }
    return toolResult(await dependencies.readPageAnswer({ ...binding }));
  });

  server.registerTool("acknowledge_tui_page_callback", {
    description: "Confirm this TUI accepted the human page submission. The platform resumes only after this acknowledgement.",
    inputSchema: {
      interactionId: z.string().trim().min(1).max(96),
      submissionId: z.string().trim().min(1).max(128),
      leaseGeneration: z.number().int().positive(),
    },
  }, async (arguments_) => {
    if (!dependencies.acknowledgePageCallback) {
      throw new Error("TUI page callback acknowledgement is unavailable for this Worker session");
    }
    return toolResult(await dependencies.acknowledgePageCallback({
      ...binding,
      interactionId: arguments_.interactionId,
      submissionId: arguments_.submissionId,
      leaseGeneration: arguments_.leaseGeneration,
    }));
  });

  return server;
}
