import { describe, expect, it, vi } from "vitest";
import { scheduleReadyLoopNodes } from "./loop-scheduler";

const now = new Date("2026-07-30T05:00:00.000Z");

const platformCandidate = {
  loopRunId: "loop_run_1",
  projectId: "project_1",
  nodeRunId: "node_run_start_1",
  nodeRunVersion: 1,
  nodeKey: "start",
  activationNo: 1,
  attemptCount: 0,
  inputSnapshot: { objective: "Ship" },
  bindingSnapshot: { parameterOverrides: {} },
  node: { key: "start", label: "Start", type: "start" as const },
};

describe("scheduleReadyLoopNodes", () => {
  it("activates platform and local nodes with concrete execution targets", async () => {
    const localCandidate = {
      ...platformCandidate,
      nodeRunId: "node_run_local_1",
      nodeKey: "implement",
      agentProfileId: "agent_profile_1",
      bindingSnapshot: { parameterOverrides: { agentProfileId: "agent_profile_1" } },
      node: {
        key: "implement",
        label: "Implement",
        type: "agent_action" as const,
        executionTarget: "either" as const,
        promptTemplate: "Implement",
      },
    };
    const activate = vi.fn().mockResolvedValue({ nodeRunId: "node", attemptId: "attempt" });

    await expect(scheduleReadyLoopNodes({
      limit: 10,
      now,
      loadReady: vi.fn().mockResolvedValue([platformCandidate, localCandidate]),
      activate,
    })).resolves.toEqual({ scanned: 2, activated: 2, contended: 0 });

    expect(activate).toHaveBeenNthCalledWith(1, expect.objectContaining({
      executionTarget: "platform",
      nodeRunId: "node_run_start_1",
    }));
    expect(activate.mock.calls[0]?.[0]).not.toHaveProperty("agentRun");
    expect(activate).toHaveBeenNthCalledWith(2, expect.objectContaining({
      executionTarget: "local",
      nodeRunId: "node_run_local_1",
      agentRun: expect.objectContaining({
        agentProfileId: "agent_profile_1",
        projectId: "project_1",
      }),
    }));
  });

  it("uses stable attempt identities and treats a repeated CAS loss as contention", async () => {
    const activate = vi.fn()
      .mockResolvedValueOnce({ nodeRunId: "node_run_start_1", attemptId: "attempt_1" })
      .mockRejectedValueOnce(Object.assign(new Error("stale"), { code: "stale_lease" }));
    const input = {
      limit: 10,
      now,
      loadReady: vi.fn().mockResolvedValue([platformCandidate]),
      activate,
    };

    await expect(scheduleReadyLoopNodes(input)).resolves.toEqual({ scanned: 1, activated: 1, contended: 0 });
    await expect(scheduleReadyLoopNodes(input)).resolves.toEqual({ scanned: 1, activated: 0, contended: 1 });

    expect(activate.mock.calls[0]?.[0]).toMatchObject({
      attemptId: activate.mock.calls[1]?.[0].attemptId,
    });
  });

  it("activates ready nodes regardless of the legacy rollout allowlist", async () => {
    const activate = vi.fn();

    await expect(scheduleReadyLoopNodes({
      limit: 10,
      now,
      loadReady: vi.fn().mockResolvedValue([platformCandidate]),
      activate,
    })).resolves.toEqual({ scanned: 1, activated: 1, contended: 0 });

    expect(activate).toHaveBeenCalledOnce();
  });

  it("uses the sole allowed AgentProfile when an older Run omitted the override", async () => {
    const activate = vi.fn().mockResolvedValue({ nodeRunId: "node", attemptId: "attempt" });
    const localCandidate = {
      ...platformCandidate,
      nodeKey: "implement",
      bindingSnapshot: { parameterOverrides: {}, allowedAgentProfileIds: ["agent_profile_gelsang_codex"] },
      node: {
        key: "implement",
        label: "Implement",
        type: "agent_action" as const,
        executionTarget: "local" as const,
        promptTemplate: "Implement",
      },
    };

    await expect(scheduleReadyLoopNodes({
      limit: 10,
      now,
      loadReady: vi.fn().mockResolvedValue([localCandidate]),
      activate,
    })).resolves.toMatchObject({ scanned: 1, activated: 1, contended: 0 });
    expect(activate).toHaveBeenCalledWith(expect.objectContaining({
      agentRun: expect.objectContaining({ agentProfileId: "agent_profile_gelsang_codex" }),
    }));
  });

  it("does not dispatch a v2 stage to a Worker without an explicit v2 capability", async () => {
    const activate = vi.fn();
    await expect(scheduleReadyLoopNodes({
      limit: 10,
      now,
      loadReady: vi.fn().mockResolvedValue([{
        ...platformCandidate,
        requiredLoopContractVersion: 2,
        workerSupportedLoopContractVersions: [1],
      }]),
      activate,
    })).resolves.toEqual({ scanned: 0, activated: 0, contended: 0 });
    expect(activate).not.toHaveBeenCalled();
  });

  it("does not trust an unverified AgentProfile ID from the binding snapshot", async () => {
    const activate = vi.fn();
    const localCandidate = {
      ...platformCandidate,
      nodeKey: "implement",
      node: {
        key: "implement",
        label: "Implement",
        type: "agent_action" as const,
        executionTarget: "local" as const,
        promptTemplate: "Implement",
      },
      bindingSnapshot: { parameterOverrides: { agentProfileId: "unverified_profile" } },
    };

    await expect(scheduleReadyLoopNodes({
      limit: 10,
      now,
      loadReady: vi.fn().mockResolvedValue([localCandidate]),
      activate,
    })).rejects.toMatchObject({ code: "validation_failed" });

    expect(activate).not.toHaveBeenCalled();
  });

  it("routes a declared Human Gate through the gate-aware dispatcher", async () => {
    const activate = vi.fn();
    const dispatch = vi.fn().mockResolvedValue({ status: "waiting_approval" });
    const humanGate = {
      ...platformCandidate,
      nodeRunId: "node_run_review_1",
      nodeKey: "review",
      node: {
        key: "review",
        label: "Review",
        type: "human_gate" as const,
        executionTarget: "platform" as const,
        prompt: "Review the result",
      },
    };

    await scheduleReadyLoopNodes({
      limit: 10,
      now,
      loadReady: vi.fn().mockResolvedValue([humanGate]),
      activate,
      dispatch,
    });

    expect(dispatch).toHaveBeenCalledWith(
      humanGate,
      expect.objectContaining({ nodeRunId: "node_run_review_1", executionTarget: "platform" }),
    );
    expect(activate).not.toHaveBeenCalled();
  });

  it("dispatches a platform-defined Git sync action to a Linux Worker with an AgentRun lease", async () => {
    const activate = vi.fn().mockResolvedValue({ nodeRunId: "node", attemptId: "attempt" });
    const syncCandidate = {
      ...platformCandidate,
      nodeRunId: "node_run_sync_1",
      nodeKey: "sync_worker_git",
      agentProfileId: "agent_profile_1",
      node: {
        key: "sync_worker_git",
        label: "同步 Worker Git 规则",
        type: "platform_action" as const,
        executionTarget: "worker" as const,
        action: "worker.git.sync",
      },
    };

    await expect(scheduleReadyLoopNodes({
      limit: 10,
      now,
      loadReady: vi.fn().mockResolvedValue([syncCandidate]),
      activate,
    })).resolves.toEqual({ scanned: 1, activated: 1, contended: 0 });

    expect(activate).toHaveBeenCalledWith(expect.objectContaining({
      executionTarget: "local",
      agentRun: expect.objectContaining({
        agentProfileId: "agent_profile_1",
        projectId: "project_1",
      }),
    }));
  });

  it("dispatches the Worker Git sync with an execution identity but no model requirement", async () => {
    const activate = vi.fn().mockResolvedValue({ nodeRunId: "node", attemptId: "attempt" });
    const syncCandidate = {
      ...platformCandidate,
      nodeRunId: "node_run_sync_without_model_1",
      nodeKey: "sync_worker_git",
      agentProfileId: "agent_profile_1",
      bindingSnapshot: { parameterOverrides: {}, allowedAgentProfileIds: ["agent_profile_1"] },
      node: {
        key: "sync_worker_git",
        label: "同步 Worker Git 规则",
        type: "platform_action" as const,
        executionTarget: "worker" as const,
        action: "worker.git.sync",
      },
    };

    await expect(scheduleReadyLoopNodes({
      limit: 10,
      now,
      loadReady: vi.fn().mockResolvedValue([syncCandidate]),
      activate,
    })).resolves.toEqual({ scanned: 1, activated: 1, contended: 0 });

    expect(activate).toHaveBeenCalledWith(expect.objectContaining({
      executionTarget: "local",
      agentRun: expect.objectContaining({
        projectId: "project_1",
        agentProfileId: "agent_profile_1",
      }),
    }));
  });

  it("routes a configuration-blocked local node without constructing an AgentRun", async () => {
    const activate = vi.fn();
    const dispatch = vi.fn().mockResolvedValue({ status: "waiting_configuration" });
    const blocked = {
      ...platformCandidate,
      nodeRunId: "node_run_local_1",
      nodeKey: "implement",
      localExecutionReadiness: {
        ready: false,
        reason: "profile_not_allowed",
        configurationVersion: "binding:3|profile:none|worker:0|runtime:0|workspace:0|grant:0",
        evidence: {},
      },
      node: {
        key: "implement",
        label: "Implement",
        type: "agent_action" as const,
        executionTarget: "local" as const,
        promptTemplate: "Implement",
      },
    };

    await expect(scheduleReadyLoopNodes({
      limit: 10,
      now,
      loadReady: vi.fn().mockResolvedValue([blocked]),
      activate,
      dispatch,
    })).resolves.toEqual({ scanned: 1, activated: 1, contended: 0 });

    expect(dispatch).toHaveBeenCalledWith(blocked, expect.not.objectContaining({ agentRun: expect.anything() }));
    expect(activate).not.toHaveBeenCalled();
  });

  it("routes a configuration-blocked extension to the local execution plane without an AgentRun", async () => {
    const dispatch = vi.fn().mockResolvedValue({ status: "waiting_configuration" });
    const blocked = {
      ...platformCandidate,
      nodeRunId: "node_run_plugin_1",
      nodeKey: "trim",
      localExecutionReadiness: {
        ready: false,
        reason: "plugin_scan_pending",
        configurationVersion: "plugin:scan:pending",
        evidence: {},
      },
      node: {
        key: "trim",
        label: "Trim video",
        type: "extension_action" as const,
        executionTarget: "worker" as const,
        packageId: "io.humanthread.examples.video-trim",
        packageVersion: "0.1.0",
        packageDigest: `sha256:${"a".repeat(64)}`,
        nodeType: "video.trim@1",
        projectGrantId: "b".repeat(32),
        config: {},
        offlinePolicy: "online_required" as const,
      },
    };

    await expect(scheduleReadyLoopNodes({
      limit: 10,
      now,
      loadReady: vi.fn().mockResolvedValue([blocked]),
      activate: vi.fn(),
      dispatch,
    })).resolves.toEqual({ scanned: 1, activated: 1, contended: 0 });

    expect(dispatch).toHaveBeenCalledWith(blocked, expect.objectContaining({
      executionTarget: "local",
      nodeRunId: "node_run_plugin_1",
    }));
    expect(dispatch.mock.calls[0]?.[1]).not.toHaveProperty("agentRun");
  });

  it("dispatches a ready extension with a unified local AgentRun lease", async () => {
    const dispatch = vi.fn().mockResolvedValue({ status: "assigned" });
    const extension = {
      ...platformCandidate,
      nodeRunId: "node_run_plugin_ready_1",
      nodeKey: "trim",
      agentProfileId: "profile_worker_identity",
      localExecutionReadiness: {
        ready: true,
        reason: null,
        configurationVersion: "configuration:plugin-ready",
        evidence: {},
      },
      node: {
        key: "trim",
        label: "Trim video",
        type: "extension_action" as const,
        executionTarget: "worker" as const,
        packageId: "io.humanthread.examples.video-trim",
        packageVersion: "0.1.0",
        packageDigest: `sha256:${"a".repeat(64)}`,
        nodeType: "video.trim@1",
        projectGrantId: "b".repeat(32),
        config: {},
        offlinePolicy: "online_required" as const,
      },
    };

    await expect(scheduleReadyLoopNodes({
      limit: 10,
      now,
      loadReady: vi.fn().mockResolvedValue([extension]),
      activate: vi.fn(),
      dispatch,
    })).resolves.toEqual({ scanned: 1, activated: 1, contended: 0 });

    expect(dispatch).toHaveBeenCalledWith(extension, expect.objectContaining({
      executionTarget: "local",
      agentRun: expect.objectContaining({
        agentProfileId: "profile_worker_identity",
        projectId: "project_1",
      }),
    }));
  });
});
