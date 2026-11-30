import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorkerChecklistMcpServer } from "./worker-checklist-mcp";

const closes: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(closes.splice(0).map((close) => close()));
});

async function connect(dependencies: Parameters<typeof createWorkerChecklistMcpServer>[0]["dependencies"]) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createWorkerChecklistMcpServer({
    agentRunId: "agent_run_1",
    poolId: "a".repeat(32),
    sessionId: "session_1",
    dependencies,
  });
  const client = new Client({ name: "worker-checklist-test", version: "1.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  closes.push(async () => {
    await client.close();
    await server.close();
  });
  return client;
}

describe("Worker checklist MCP", () => {
  it("exposes only lease-bound checklist tools and injects identity server-side", async () => {
    const writeChecklist = vi.fn().mockResolvedValue({ acceptedThroughSequence: 4 });
    const client = await connect({ writeChecklist });

    const listed = await client.listTools();
    expect(listed.tools.map((tool) => tool.name)).toEqual([
      "create_runtime_checklist",
      "update_runtime_checklist",
      "request_workflow_intervention",
      "get_workflow_intervention",
      "open_tui_page_interaction",
      "await_tui_page_interaction",
      "get_tui_page_answer",
      "acknowledge_tui_page_callback",
    ]);
    expect(listed.tools[0]?.inputSchema.properties).not.toHaveProperty("loopRunId");
    // The intervention tool must not accept a caller supplied identity either.
    expect(listed.tools[2]?.inputSchema.properties).not.toHaveProperty("loopNodeAttemptId");

    const result = await client.callTool({
      name: "create_runtime_checklist",
      arguments: {
        checklist: [{ id: "inspect", title: "Inspect repository", status: "not_started", evidenceRefs: [] }],
      },
    });

    expect(result.structuredContent).toMatchObject({ acceptedThroughSequence: 4 });
    expect(writeChecklist).toHaveBeenCalledWith({
      agentRunId: "agent_run_1",
      poolId: "a".repeat(32),
      sessionId: "session_1",
      operation: "create",
      payload: { checklist: [{ id: "inspect", title: "Inspect repository", status: "not_started", evidenceRefs: [] }] },
    });
  });

  it("reads back the answer the platform handed over instead of asking again", async () => {
    const readPageAnswer = vi.fn().mockResolvedValue({
      status: "available",
      interactionId: "interaction_1",
      submissionId: "submission_1",
      answers: { decision: ["approve"] },
      body: "approved",
      submittedAt: "2026-08-24T07:59:00.000Z",
      consumedByAttemptKey: "e".repeat(32),
    });
    const client = await connect({ writeChecklist: vi.fn(), readPageAnswer });

    const read = await client.callTool({ name: "get_tui_page_answer", arguments: {} });

    expect(read.structuredContent).toMatchObject({
      status: "available",
      interactionId: "interaction_1",
      submissionId: "submission_1",
    });
    expect(readPageAnswer).toHaveBeenCalledWith({
      agentRunId: "agent_run_1",
      poolId: "a".repeat(32),
      sessionId: "session_1",
    });
  });

  it("reports no handed over answer when the stage never had one", async () => {
    const readPageAnswer = vi.fn().mockResolvedValue({ status: "none" });
    const client = await connect({ writeChecklist: vi.fn(), readPageAnswer });

    const read = await client.callTool({ name: "get_tui_page_answer", arguments: {} });

    expect(read.structuredContent).toMatchObject({ status: "none" });
  });

  it("returns a structured conflict instead of leaking the persistence error", async () => {
    const openPageInteraction = vi.fn().mockRejectedValue(Object.assign(
      new Error("PERSISTENCE_DETAIL_MUST_NOT_LEAK"),
      { code: "tui_page_conflict" },
    ));
    const client = await connect({ writeChecklist: vi.fn(), openPageInteraction });

    const result = await client.callTool({
      name: "open_tui_page_interaction",
      arguments: { commandId: "command_1", title: "章节审阅", entryPath: "pages/index.html" },
    });

    // Agent 必须拿到一个可识别的错误码，而不是一段会被它转述进正文的堆栈；
    // isError 让模型与平台都把这次调用当作失败，不会按成功收尾。
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ ok: false, errorCode: "tui_page_conflict" });
    expect(JSON.stringify(result.structuredContent)).not.toContain("PERSISTENCE_DETAIL_MUST_NOT_LEAK");
  });

  it("maps an unexpected page failure to an unavailable code", async () => {
    const openPageInteraction = vi.fn().mockRejectedValue(new Error("connect ECONNREFUSED 192.0.2.10:3306"));
    const client = await connect({ writeChecklist: vi.fn(), openPageInteraction });

    const result = await client.callTool({
      name: "open_tui_page_interaction",
      arguments: { commandId: "command_1", title: "章节审阅", entryPath: "pages/index.html" },
    });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ ok: false, errorCode: "tui_page_unavailable" });
    expect(JSON.stringify(result.structuredContent)).not.toContain("ECONNREFUSED");
  });

  it("supports MCP resource discovery for the execution protocol", async () => {
    const client = await connect({ writeChecklist: vi.fn() });

    const resources = await client.listResources();

    expect(resources.resources).toEqual(expect.arrayContaining([
      expect.objectContaining({ uri: "humanthread://worker-checklist/protocol" }),
    ]));
  });

  it("exposes the TUI page interaction tools without accepting caller identities", async () => {
    const openPageInteraction = vi.fn().mockResolvedValue({
      interactionId: "interaction_1",
      publicPath: "/loop-interactions/interaction_1",
      status: "open",
    });
    const awaitPageInteraction = vi.fn().mockResolvedValue({
      submissionId: "submission_1",
      status: "running",
    });
    const client = await connect({
      writeChecklist: vi.fn(),
      openPageInteraction,
      awaitPageInteraction,
    });

    const listed = await client.listTools();
    const names = listed.tools.map((tool) => tool.name);
    expect(names).toContain("open_tui_page_interaction");
    expect(names).toContain("await_tui_page_interaction");
    const openTool = listed.tools.find((tool) => tool.name === "open_tui_page_interaction");
    expect(openTool?.inputSchema.properties).not.toHaveProperty("loopNodeAttemptId");
    expect(openTool?.inputSchema.properties).not.toHaveProperty("loopRunId");

    const opened = await client.callTool({
      name: "open_tui_page_interaction",
      arguments: { commandId: "command_1", title: "章节审阅", entryPath: "pages/index.html" },
    });
    expect(opened.structuredContent).toMatchObject({ status: "open", publicPath: expect.stringContaining("/loop-interactions/") });
    expect(openPageInteraction).toHaveBeenCalledWith({
      agentRunId: "agent_run_1",
      poolId: "a".repeat(32),
      sessionId: "session_1",
      commandId: "command_1",
      title: "章节审阅",
      entryPath: "pages/index.html",
    });

    const awaited = await client.callTool({ name: "await_tui_page_interaction", arguments: {} });
    expect(awaited.structuredContent).toMatchObject({ status: "running" });
    expect(awaitPageInteraction).toHaveBeenCalledWith({
      agentRunId: "agent_run_1",
      poolId: "a".repeat(32),
      sessionId: "session_1",
    });

    const acknowledgePageCallback = vi.fn().mockResolvedValue({
      status: "running",
      loopRunId: "loop_run_1",
      loopNodeRunId: "node_run_1",
    });
    const acknowledgingClient = await connect({
      writeChecklist: vi.fn(),
      acknowledgePageCallback,
    });
    const ack = await acknowledgingClient.callTool({
      name: "acknowledge_tui_page_callback",
      arguments: { interactionId: "interaction_1", submissionId: "submission_1", leaseGeneration: 2 },
    });
    expect(ack.structuredContent).toMatchObject({ status: "running" });
    expect(acknowledgePageCallback).toHaveBeenCalledWith(expect.objectContaining({
      interactionId: "interaction_1",
      submissionId: "submission_1",
      leaseGeneration: 2,
    }));
  });

  it("rejects caller supplied lease identity and validates failure reasons", async () => {
    const writeChecklist = vi.fn();
    const client = await connect({ writeChecklist });

    const spoofed = await client.callTool({
      name: "update_runtime_checklist",
      arguments: { itemId: "inspect", status: "failed", loopRunId: "spoofed" },
    });
    expect(spoofed.isError).toBe(true);
    const missingReason = await client.callTool({
      name: "update_runtime_checklist",
      arguments: { itemId: "inspect", status: "failed" },
    });
    expect(missingReason.isError).toBe(true);
    expect(writeChecklist).not.toHaveBeenCalled();
  });

  it("accepts the documented null reason while still rejecting a missing failure reason", async () => {
    // The runtime protocol's own example uses `"reason": null` for items that
    // have no reason. Rejecting it made create_runtime_checklist fail inside
    // the real TUI, so the model could not register its checklist at all.
    const writeChecklist = vi.fn().mockResolvedValue({ acceptedThroughSequence: 1 });
    const client = await connect({ writeChecklist });

    const created = await client.callTool({
      name: "create_runtime_checklist",
      arguments: {
        checklist: [
          { id: "inspect", title: "Inspect repository", status: "not_started", reason: null, evidenceRefs: [] },
        ],
      },
    });

    expect(created.isError).toBeFalsy();
    expect(writeChecklist).toHaveBeenCalledWith(expect.objectContaining({
      operation: "create",
      payload: {
        checklist: [
          { id: "inspect", title: "Inspect repository", status: "not_started", evidenceRefs: [] },
        ],
      },
    }));

    writeChecklist.mockClear();
    const updated = await client.callTool({
      name: "update_runtime_checklist",
      arguments: { itemId: "inspect", status: "in_progress", reason: null, evidenceRefs: [] },
    });
    expect(updated.isError).toBeFalsy();
    expect(writeChecklist).toHaveBeenCalledWith(expect.objectContaining({
      payload: { itemId: "inspect", status: "in_progress", evidenceRefs: [] },
    }));

    // A nullable field must not weaken the rule that failed/skipped items need
    // a real reason.
    writeChecklist.mockClear();
    const missing = await client.callTool({
      name: "update_runtime_checklist",
      arguments: { itemId: "inspect", status: "failed", reason: null },
    });
    expect(missing.isError).toBe(true);
    expect(writeChecklist).not.toHaveBeenCalled();
  });

  it("lets the executing agent open a human intervention bound to its own attempt", async () => {
    const writeChecklist = vi.fn();
    const requestIntervention = vi.fn().mockResolvedValue({
      interactionId: "interaction_1",
      status: "open",
      loopRunId: "loop_run_1",
    });
    const client = await connect({ writeChecklist, requestIntervention });

    const result = await client.callTool({
      name: "request_workflow_intervention",
      arguments: {
        commandId: "cmd_1",
        reason: "CH-019 draft is missing; the plan is still awaiting confirmation.",
      },
    });

    expect(result.isError).toBeFalsy();
    // Identity is injected from the authenticated lease, never from the caller.
    expect(requestIntervention).toHaveBeenCalledWith({
      agentRunId: "agent_run_1",
      poolId: "a".repeat(32),
      sessionId: "session_1",
      commandId: "cmd_1",
      reason: "CH-019 draft is missing; the plan is still awaiting confirmation.",
    });
  });

  it("reads the human decision back so a resumed stage does not re-ask", async () => {
    const readIntervention = vi.fn().mockResolvedValue({
      interactionId: "interaction_1",
      status: "confirmed",
      decision: { decision: "confirmed", reason: "plan approved", selectedEdgeId: null },
      messages: [{ sequence: 2, actorType: "user", body: "plan approved", structuredAnswers: {} }],
    });
    const client = await connect({ writeChecklist: vi.fn(), readIntervention });

    const result = await client.callTool({
      name: "get_workflow_intervention",
      arguments: {},
    });

    expect(result.isError).toBeFalsy();
    expect(readIntervention).toHaveBeenCalledWith({
      agentRunId: "agent_run_1",
      poolId: "a".repeat(32),
      sessionId: "session_1",
    });
    expect(result.structuredContent).toMatchObject({ status: "confirmed" });
  });

  it("ignores a caller supplied loop identity when opening an intervention", async () => {
    const requestIntervention = vi.fn().mockResolvedValue({
      interactionId: "interaction_1",
      status: "open",
      loopRunId: "loop_run_1",
    });
    const client = await connect({ writeChecklist: vi.fn(), requestIntervention });

    const result = await client.callTool({
      name: "request_workflow_intervention",
      arguments: {
        commandId: "cmd_1",
        reason: "needs a human",
        loopNodeAttemptId: "spoofed",
      },
    });

    expect(result.isError).toBeFalsy();
    // The caller cannot redirect the intervention to another Attempt: only the
    // lease-bound identity reaches the platform.
    expect(requestIntervention).toHaveBeenCalledWith({
      agentRunId: "agent_run_1",
      poolId: "a".repeat(32),
      sessionId: "session_1",
      commandId: "cmd_1",
      reason: "needs a human",
    });
  });

  it("passes Agent-supplied review pages through to the intervention", async () => {
    const requestIntervention = vi.fn().mockResolvedValue({
      interactionId: "interaction_1",
      status: "open",
      loopRunId: "loop_run_1",
    });
    const client = await connect({ writeChecklist: vi.fn(), requestIntervention });

    const result = await client.callTool({
      name: "request_workflow_intervention",
      arguments: {
        commandId: "cmd_1",
        reason: "请确认第十九至二十一章的规划",
        pages: [{
          fileName: "JT100031-chapter-plan.html",
          html: "<!doctype html><title>chapter plan</title>",
        }],
      },
    });

    expect(result.isError).toBeFalsy();
    // The human must be able to read the page the Agent rendered, so the page
    // travels with the intervention rather than being described in prose.
    expect(requestIntervention).toHaveBeenCalledWith({
      agentRunId: "agent_run_1",
      poolId: "a".repeat(32),
      sessionId: "session_1",
      commandId: "cmd_1",
      reason: "请确认第十九至二十一章的规划",
      pages: [{
        fileName: "JT100031-chapter-plan.html",
        html: "<!doctype html><title>chapter plan</title>",
      }],
    });
  });
});
