import { describe, expect, it, vi } from "vitest";
import { validPluginManifest } from "@humanthread/plugin-sdk/test-fixture";
import type { LoopGraphV2 } from "@humanthread/shared";
import { resolveRunGraphSnapshotV2 } from "@humanthread/orchestration-core";
import { gatewayCompanyDigest, gatewayProjectDigest } from "@humanthread/db";
import {
  dispatchProductionReadyNode,
  createWorkerCursorCleanupGate,
  evaluateLocalExecutionReadiness,
  expirePendingRuntimeSafetyApprovals,
  loadWaitingConfigurationCandidates,
  loadPersistedLocalExecutionReadiness,
  loadWaitingLoopCandidates,
  matchReadyNodeRuntimeApproval,
  recoverExpiredRunAtomically,
  resumeWaitingConfigurationNodes,
  resolveReadyLoopGraph,
  resolveProductionOutboxTopics,
  assignmentAutomationAction,
  loadReadyLoopNodes,
} from "./production-runtime";

describe("每进程Worker游标小时清理门控", () => {
  const now = new Date("2026-11-08T00:00:00.000Z");
  it("首次执行，小时内不随poll重复，整小时后允许再执行", async () => {
    const cleanup = vi.fn().mockResolvedValue({ count: 0 });
    const gate = createWorkerCursorCleanupGate(cleanup);
    await gate(now);
    await gate(new Date(now.getTime() + 3_599_999));
    expect(cleanup).toHaveBeenCalledTimes(1);
    await gate(new Date(now.getTime() + 3_600_000));
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(cleanup).toHaveBeenCalledWith({ now });
  });
  it("慢清理跨小时仍不并发重叠且所有调用等待同一个结果", async () => {
    let resolve!: (result: { count: number }) => void;
    const cleanup = vi.fn(() => new Promise<{ count: number }>((done) => { resolve = done; }));
    const gate = createWorkerCursorCleanupGate(cleanup);
    const first = gate(now);
    const second = gate(new Date(now.getTime() + 3_600_000));
    expect(cleanup).toHaveBeenCalledTimes(1);
    resolve({ count: 1 });
    await Promise.all([first, second]);
  });
  it("失败原error传播，失败后也冷却一小时再重试", async () => {
    const error = new Error("database unavailable");
    const cleanup = vi.fn().mockRejectedValueOnce(error).mockResolvedValue({ count: 0 });
    const gate = createWorkerCursorCleanupGate(cleanup);
    await expect(gate(now)).rejects.toBe(error);
    await gate(new Date(now.getTime() + 3_599_999));
    expect(cleanup).toHaveBeenCalledTimes(1);
    await gate(new Date(now.getTime() + 3_600_000));
    expect(cleanup).toHaveBeenCalledTimes(2);
  });
  it("拒绝无效时间，零IO", async () => {
    const cleanup = vi.fn();
    await expect(createWorkerCursorCleanupGate(cleanup)(new Date("invalid"))).rejects.toThrow();
    expect(cleanup).not.toHaveBeenCalled();
  });
});

const readyGraphV2 = {
  schemaVersion: 2,
  inputSchema: { type: "object" },
  outputSchema: { type: "object" },
  limits: { maxStages: 3, maxRepeatCount: 2 },
  nodes: [
    { key: "start", nodeId: "start_v2", label: "Start", type: "start" },
    {
      key: "work",
      nodeId: "work_v2",
      label: "Work",
      type: "agent_action",
      executionTarget: "local",
      promptTemplate: "Work",
      offlinePolicy: "local_capable",
    },
    { key: "end", nodeId: "end_v2", label: "End", type: "end" },
  ],
  edges: [
    { id: "start-work", source: "start", target: "work", kind: "normal", outcome: "success" },
    { id: "work-end", source: "work", target: "end", kind: "normal", outcome: "success" },
  ],
  routingMetadata: {
    work_v2: { responsibility: "Complete the work stage." },
  },
} satisfies LoopGraphV2;

describe("resolveReadyLoopGraph", () => {
  it("resolves a V2 run snapshot without sending routing metadata through the V1 schema", () => {
    const snapshot = resolveRunGraphSnapshotV2({
      rootLoopVersionId: "loop_version_v2",
      versions: [{
        loopDefinitionId: "loop_definition_v2",
        loopVersionId: "loop_version_v2",
        scope: "project",
        graph: readyGraphV2,
      }],
    });

    const graph = resolveReadyLoopGraph({
      loopVersionId: "loop_version_v2",
      runGraphSnapshot: snapshot,
      publishedGraph: readyGraphV2,
    });

    expect(graph.schemaVersion).toBe(1);
    expect(graph.nodes.find((node) => node.key === "work")).toMatchObject({
      nodeId: "work_v2",
      type: "agent_action",
      promptTemplate: "Work",
    });
    expect(() => resolveReadyLoopGraph({
      loopVersionId: "loop_version_other",
      runGraphSnapshot: snapshot,
      publishedGraph: readyGraphV2,
    })).toThrow(/outside.*snapshot/iu);
  });

  it("falls back to the published graph for legacy runs without a snapshot", () => {
    const { routingMetadata: _routingMetadata, ...legacyGraph } = readyGraphV2;
    const graph = resolveReadyLoopGraph({
      loopVersionId: "loop_version_legacy",
      runGraphSnapshot: null,
      publishedGraph: {
        ...legacyGraph,
        schemaVersion: 1,
      },
    });

    expect(graph.schemaVersion).toBe(1);
    expect(graph.nodes).toHaveLength(3);
  });
});

const readyCandidate = {
  loopRunId: "loop_run_1",
  projectId: "project_1",
  nodeRunId: "node_run_1",
  nodeRunVersion: 1,
  nodeKey: "start",
  activationNo: 1,
  attemptCount: 0,
  inputSnapshot: { objective: "Ship" },
  bindingSnapshot: {},
  agentProfileId: "profile_1",
  node: {
    key: "start",
    label: "Start",
    type: "start" as const,
  },
};

const assignment = {
  loopRunId: "loop_run_1",
  nodeRunId: "node_run_1",
  nodeRunVersion: 1,
  nodeKey: "start",
  activationNo: 1,
  inputSnapshot: { objective: "Ship" },
  executionTarget: "platform" as const,
  attemptId: "loop_attempt:1",
  occurredAt: new Date("2026-07-31T02:00:00.000Z"),
  correlationId: "loop:loop_run_1",
  actor: { type: "system" as const, id: "loop-scheduler" },
};

function dispatchDependencies() {
  const tx = {
    loopNodeRun: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    loopRun: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    approvalRequest: { create: vi.fn().mockResolvedValue({ id: "approval_1" }) },
  };
  return {
    tx,
    activate: vi.fn().mockResolvedValue({ status: "activated" }),
    routeHumanGate: vi.fn().mockResolvedValue({
      status: "routed",
      selectedEdgeId: "review_to_code",
      targetNodeRunId: "loop-node:loop_run_1:code:2",
    }),
    db: { $transaction: vi.fn(async (callback: (value: typeof tx) => Promise<unknown>) => callback(tx)) },
  };
}

describe("dispatchProductionReadyNode", () => {
  it("activates an allowed no-human node without an approval transaction", async () => {
    const dependencies = dispatchDependencies();

    await dispatchProductionReadyNode(readyCandidate, assignment, dependencies);

    expect(dependencies.activate).toHaveBeenCalledWith(assignment);
    expect(dependencies.db.$transaction).not.toHaveBeenCalled();
    expect(dependencies.tx.approvalRequest.create).not.toHaveBeenCalled();
  });

  it("routes an auto-adopted Human Gate without creating an approval or assignment", async () => {
    const dependencies = dispatchDependencies();
    const candidate = {
      ...readyCandidate,
      nodeKey: "review",
      nodeRunId: "node_run_review_1",
      autoAdoptRecommendation: true,
      recommendation: {
        outcome: "rework" as const,
        selectedEdgeId: "review_to_code",
        reasonCode: "quality_below_threshold",
        summary: "Audit found issues",
      },
      node: {
        key: "review",
        label: "Review",
        type: "human_gate" as const,
        executionTarget: "platform" as const,
        prompt: "Review",
      },
      humanGateRoutes: {
        pass: ["review_to_end"],
        rework: ["review_to_code"],
        reject: ["review_to_rejected"],
      },
    };

    await expect(dispatchProductionReadyNode(candidate, {
      ...assignment,
      nodeRunId: "node_run_review_1",
      nodeKey: "review",
      executionTarget: "platform",
      agentRun: undefined,
    }, dependencies as never)).resolves.toMatchObject({ status: "routed" });

    expect(dependencies.routeHumanGate).toHaveBeenCalledWith(expect.objectContaining({
      outcome: "rework",
      selectedEdgeId: "review_to_code",
      commandId: expect.stringMatching(/^loop-auto-adopt:/u),
    }));
    expect(dependencies.activate).not.toHaveBeenCalled();
    expect(dependencies.tx.approvalRequest.create).not.toHaveBeenCalled();
  });

  it("persists a declared Human Gate as one durable approval wait", async () => {
    const dependencies = dispatchDependencies();
    const candidate = {
      ...readyCandidate,
      nodeKey: "review",
      nodeRunId: "node_run_review_1",
      node: {
        key: "review",
        label: "Review",
        type: "human_gate" as const,
        executionTarget: "platform" as const,
        prompt: "Review",
      },
      humanGateRoutes: {
        pass: ["review_to_end"],
        rework: ["review_to_code"],
        reject: ["review_to_rejected"],
      },
    };

    await dispatchProductionReadyNode(candidate, {
      ...assignment,
      nodeRunId: "node_run_review_1",
      nodeKey: "review",
      executionTarget: "platform",
      agentRun: undefined,
    }, dependencies);

    expect(dependencies.activate).not.toHaveBeenCalled();
    expect(dependencies.db.$transaction).toHaveBeenCalledOnce();
    expect(dependencies.tx.loopNodeRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "waiting_approval", waitingReason: "human_gate" }),
    }));
    expect(dependencies.tx.loopRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "waiting" }),
    }));
    expect(dependencies.tx.approvalRequest.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        type: "loop_human_gate",
        status: "pending",
        requestPayload: expect.objectContaining({
          routes: { pass: ["review_to_end"], rework: ["review_to_code"], reject: ["review_to_rejected"] },
        }),
      }),
    }));
  });

  it("persists a runtime safety wait when assignment policy requires approval", async () => {
    const dependencies = dispatchDependencies();

    await dispatchProductionReadyNode({
      ...readyCandidate,
      node: { key: "publish", label: "Publish", type: "platform_action" as const, executionTarget: "platform" as const },
      policyDecision: {
        outcome: "require_approval" as const,
        reasonCode: "automation_grant_scope_miss",
        matchedGrantId: null,
      },
      actionFingerprint: "sha256:git-push",
    }, assignment, dependencies);

    expect(dependencies.activate).not.toHaveBeenCalled();
    expect(dependencies.tx.approvalRequest.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        type: "loop_runtime_safety",
        requestPayload: expect.objectContaining({ actionFingerprint: "sha256:git-push" }),
      }),
    }));
  });

  it("defaults an unevaluated local agent node to automatic assignment", async () => {
    const dependencies = dispatchDependencies();
    const candidate = {
      ...readyCandidate,
      nodeKey: "code",
      nodeRunId: "node_run_code_1",
      agentProfileId: "profile_1",
      node: {
        key: "code",
        label: "Code",
        type: "agent_action" as const,
        executionTarget: "local" as const,
        promptTemplate: "Implement",
      },
    };

    await dispatchProductionReadyNode(candidate, {
      ...assignment,
      nodeKey: "code",
      nodeRunId: "node_run_code_1",
      executionTarget: "local",
      agentRun: {
        id: "agent_run_1",
        projectId: "project_1",
        agentProfileId: "profile_1",
        inputSnapshot: { objective: "Ship" },
      },
    }, dependencies);

    expect(dependencies.activate).toHaveBeenCalledOnce();
    expect(dependencies.tx.approvalRequest.create).not.toHaveBeenCalled();
  });

  it("waits for missing local configuration without creating an AgentRun", async () => {
    const dependencies = dispatchDependencies();
    const waitForConfiguration = vi.fn().mockResolvedValue({ status: "waiting_configuration" });
    const candidate = {
      ...readyCandidate,
      nodeKey: "code",
      nodeRunId: "node_run_code_1",
      agentProfileId: "profile_codex",
      localExecutionReadiness: {
        ready: false as const,
        reason: "workspace_missing" as const,
        configurationVersion: "binding:3|workspace:0",
        evidence: {
          bindingId: "binding_1",
          bindingVersion: 3,
          agentProfileId: "profile_codex",
          provider: "codex",
          workerId: "local-worker:device_1",
          workerVersion: 4,
          deviceId: "device_1",
          runtimeProfileId: "runtime_1",
          runtimeVersion: 2,
          workspaceBindingId: null,
          workspaceConfigurationVersion: null,
          automationGrantId: "grant_1",
          automationGrantVersion: 1,
        },
      },
      configurationRecipientUserId: "user_1",
      node: {
        key: "code",
        label: "Code",
        type: "agent_action" as const,
        executionTarget: "local" as const,
        promptTemplate: "Implement",
      },
    };

    await expect(dispatchProductionReadyNode(candidate, {
      ...assignment,
      nodeKey: "code",
      nodeRunId: "node_run_code_1",
      executionTarget: "local",
      agentRun: {
        id: "agent_run_1",
        projectId: "project_1",
        agentProfileId: "profile_codex",
        inputSnapshot: { objective: "Ship" },
      },
    }, {
      ...dependencies,
      waitForConfiguration,
    } as never)).resolves.toMatchObject({ status: "waiting_configuration" });

    expect(waitForConfiguration).toHaveBeenCalledWith(expect.objectContaining({
      nodeRunId: "node_run_code_1",
      waitingReason: "workspace_missing",
      configurationVersion: "binding:3|workspace:0",
    }));
    expect(dependencies.activate).not.toHaveBeenCalled();
  });

  it("waits for a pending extension scan without activating an AgentRun", async () => {
    const dependencies = dispatchDependencies();
    const waitForConfiguration = vi.fn().mockResolvedValue({ status: "waiting_configuration" });
    const candidate = {
      ...readyCandidate,
      nodeKey: "trim",
      nodeRunId: "node_run_plugin_1",
      agentProfileId: "profile_worker_identity",
      localExecutionReadiness: {
        ready: false as const,
        reason: "plugin_scan_pending" as const,
        configurationVersion: "configuration:plugin-pending",
        evidence: {
          bindingId: "binding_1",
          bindingVersion: 3,
          agentProfileId: "profile_worker_identity",
          provider: null,
          workerId: `linux-pool:${"a".repeat(32)}`,
          workerVersion: 1,
          deviceId: null,
          runtimeProfileId: null,
          runtimeVersion: null,
          workspaceBindingId: null,
          workspaceConfigurationVersion: null,
          automationGrantId: null,
          automationGrantVersion: null,
          pluginPackageId: "io.humanthread.examples.video-trim",
          pluginVersion: "0.1.0",
          pluginDigest: `sha256:${"a".repeat(64)}`,
          pluginScanStatus: "pending_scan",
        },
      },
      configurationRecipientUserId: "user_owner",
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

    await expect(dispatchProductionReadyNode(candidate, {
      ...assignment,
      nodeKey: "trim",
      nodeRunId: "node_run_plugin_1",
      executionTarget: "local",
    }, {
      ...dependencies,
      waitForConfiguration,
    } as never)).resolves.toMatchObject({ status: "waiting_configuration" });

    expect(waitForConfiguration).toHaveBeenCalledWith(expect.objectContaining({
      nodeRunId: "node_run_plugin_1",
      waitingReason: "plugin_scan_pending",
      configurationVersion: "configuration:plugin-pending",
    }));
    expect(dependencies.activate).not.toHaveBeenCalled();
  });
});

describe("assignmentAutomationAction", () => {
  it("records Worker-owned standard actions on the local execution plane", () => {
    expect(assignmentAutomationAction({
      projectId: "project_1",
      spaceId: "space_1",
      bindingId: "binding_1",
      agentProfileId: "profile_1",
      node: {
        key: "sync_worker_git",
        label: "同步 Worker Git 规则",
        type: "platform_action",
        executionTarget: "worker",
        action: "worker.git.sync",
      },
    })).toMatchObject({
      executionPlane: "local",
      operationType: "worker.git.sync",
      requiresUserGrant: false,
    });
  });
});

describe("Worker-owned ready node production path", () => {
  it("loads the bound identity, audits local execution and activates without approval or model lookup", async () => {
    const db = {
      loopNodeRun: { findMany: vi.fn().mockResolvedValue([{
        id: "node_sync", loopRunId: "loop_run_1", nodeKey: "sync", version: 1,
        activationNo: 1, attemptCount: 0, inputSnapshot: {},
        loopRun: {
          projectId: "project_1", loopVersionId: "version_1", runGraphSnapshot: null,
          bindingId: "binding_1", version: 1,
          bindingSnapshot: { allowedAgentProfileIds: ["profile_1"] },
          grantSnapshot: {}, policySnapshot: {}, project: { spaceId: "space_1" },
          loopVersion: { id: "version_1", graph: {
            schemaVersion: 1, inputSchema: {}, outputSchema: {}, limits: { maxStages: 3, maxRepeatCount: 1 },
            nodes: [
              { key: "start", label: "开始", type: "start" },
              { key: "sync", label: "同步", type: "platform_action", executionTarget: "worker", action: "worker.git.sync" },
              { key: "end", label: "结束", type: "end" },
            ],
            edges: [
              { id: "start-sync", source: "start", target: "sync", kind: "normal", outcome: "success" },
              { id: "sync-end", source: "sync", target: "end", kind: "normal", outcome: "success" },
            ],
          } },
        },
      }]) },
      automationGrant: { findMany: vi.fn().mockResolvedValue([]) },
      approvalRequest: { findMany: vi.fn() },
      orchestrationAggregateSequence: { upsert: vi.fn().mockResolvedValue({ sequence: 1 }) },
      orchestrationEvent: { create: vi.fn() },
      outboxMessage: { create: vi.fn() },
      $transaction: vi.fn(),
    };
    db.$transaction.mockImplementation((callback) => callback(db));
    const candidates = await loadReadyLoopNodes(10, new Date("2026-10-21T04:00:00Z"), db as never);
    expect(candidates[0]).toMatchObject({ agentProfileId: "profile_1", policyDecision: { outcome: "allow" } });
    expect(db.approvalRequest.findMany).not.toHaveBeenCalled();
    expect(db.orchestrationEvent.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ payload: expect.objectContaining({ executionPlane: "local", operationType: "worker.git.sync", outcome: "allow" }) }),
    }));
    const dependencies = dispatchDependencies();
    await dispatchProductionReadyNode(candidates[0]!, { ...assignment, nodeKey: "sync", executionTarget: "local" }, dependencies);
    expect(dependencies.activate).toHaveBeenCalledOnce();
    expect(dependencies.tx.approvalRequest.create).not.toHaveBeenCalled();
  });

  it("keeps a ready extension blocked until its frozen plugin scan passes", async () => {
    const digest = `sha256:${"a".repeat(64)}`;
    const packageVersionId = "e".repeat(32);
    const projectGrantId = "b".repeat(32);
    const extension = {
      key: "trim",
      type: "extension_action" as const,
      label: "Trim video",
      executionTarget: "worker" as const,
      packageId: "io.humanthread.examples.video-trim",
      packageVersion: "0.1.0",
      packageDigest: digest,
      nodeType: "video.trim@1",
      projectGrantId,
      config: {},
      offlinePolicy: "online_required" as const,
    };
    const frozenPlugin = {
      installationId: "c".repeat(32),
      installationVersionId: "d".repeat(32),
      packageVersionId,
      packageId: extension.packageId,
      version: extension.packageVersion,
      digest,
      publisherId: "example.publisher",
      nodeType: extension.nodeType,
      entry: "dist/index.js",
      permissions: ["media.read"],
      credentialScopes: [],
      networkPolicy: "none" as const,
      projectGrantId,
      package: {
        objectKey: `plugin-packages/${packageVersionId}.htplugin`,
        sizeBytes: 4096,
        archiveSha256: "b".repeat(64),
        provider: "s3",
        scanStatus: "pending_scan",
        expiresAt: "2026-10-21T04:01:00.000Z",
      },
    };
    const db = {
      loopNodeRun: {
        findMany: vi.fn().mockResolvedValue([{
          id: "node_plugin", loopRunId: "loop_run_1", nodeKey: "trim", version: 1,
          activationNo: 1, attemptCount: 0, inputSnapshot: {},
          loopRun: {
            projectId: "project_1", loopVersionId: "version_1", runGraphSnapshot: null,
            bindingId: "binding_1", version: 1,
            bindingSnapshot: {
              id: "binding_1",
              version: 1,
              createdByUserId: "user_owner",
              allowedAgentProfileIds: ["profile_worker_identity"],
              allowedProviders: ["codex"],
              workerExecution: {
                workerPoolId: "a".repeat(32),
                workerRepositoryUrl: "https://git.example.com/project.git",
                workerBranchPolicy: { allowedBranches: ["main"] },
                workerStageConfigurations: {
                  trim: { siteId: "f".repeat(32), model: "unused-for-plugin", reasoningEffort: "low" },
                },
              },
            },
            executionSnapshot: {
              target: { type: "linux_worker_pool", workerPoolId: "a".repeat(32), poolDisplayName: "plugins" },
              plugin: frozenPlugin,
              resolvedAt: "2026-10-21T03:59:00.000Z",
              version: 1,
              workerPoolId: "a".repeat(32),
              resources: { gpu: false, unityBuild: false },
              deliveryPolicy: { requireGitDelivery: false },
              grants: [],
              logPolicy: { redactCredentials: true },
            },
            grantSnapshot: {}, policySnapshot: {},
            project: { spaceId: "space_1", ownerType: "company", ownerUserId: null, companyId: "company_1" },
            loopVersion: { id: "version_1", graph: {
              schemaVersion: 1, inputSchema: {}, outputSchema: {}, limits: { maxStages: 3, maxRepeatCount: 1 },
              nodes: [
                { key: "start", label: "开始", type: "start" },
                extension,
                { key: "end", label: "结束", type: "end" },
              ],
              edges: [
                { id: "start-trim", source: "start", target: "trim", kind: "normal", outcome: "success" },
                { id: "trim-end", source: "trim", target: "end", kind: "normal", outcome: "success" },
              ],
            } },
          },
        }]),
        findUnique: vi.fn().mockResolvedValue({
          id: "node_plugin",
          loopRunId: "loop_run_1",
          nodeKey: "trim",
          loopRun: {
            projectId: "project_1",
            bindingSnapshot: {
              id: "binding_1",
              version: 1,
              createdByUserId: "user_owner",
              allowedAgentProfileIds: ["profile_worker_identity"],
              allowedProviders: ["codex"],
              workerExecution: {
                workerPoolId: "a".repeat(32),
                workerRepositoryUrl: "https://git.example.com/project.git",
                workerBranchPolicy: { allowedBranches: ["main"] },
                workerStageConfigurations: {
                  trim: { siteId: "f".repeat(32), model: "unused-for-plugin", reasoningEffort: "low" },
                },
              },
            },
            executionSnapshot: {
              target: { type: "linux_worker_pool", workerPoolId: "a".repeat(32), poolDisplayName: "plugins" },
              plugin: frozenPlugin,
              resolvedAt: "2026-10-21T03:59:00.000Z",
              version: 1,
              workerPoolId: "a".repeat(32),
              resources: { gpu: false, unityBuild: false },
              deliveryPolicy: { requireGitDelivery: false },
              grants: [],
              logPolicy: { redactCredentials: true },
            },
            grantSnapshot: {}, policySnapshot: {},
            project: { spaceId: "space_1", ownerType: "company", ownerUserId: null, companyId: "company_1" },
          },
        }),
      },
      workerPool: { findFirst: vi.fn().mockResolvedValue({
        id: "a".repeat(32),
        status: "active",
        maxConcurrentRuns: 2,
        sessions: [{ requestedConcurrency: 2, lastSeenAt: new Date("2026-10-21T03:59:30.000Z"), linuxRuns: [] }],
      }) },
      companyPluginInstallation: { findFirst: vi.fn().mockResolvedValue({
        id: "c".repeat(32), companyId: "company_1", packageId: extension.packageId,
        status: "enabled", packageVersionId,
      }) },
      companyPluginInstallationVersion: { findFirst: vi.fn().mockResolvedValue({
        id: "d".repeat(32), installationId: "c".repeat(32), packageVersionId, status: "active",
      }) },
      pluginPackageVersion: { findUnique: vi.fn().mockResolvedValue({
        id: packageVersionId,
        companyId: "company_1",
        packageId: extension.packageId,
        version: extension.packageVersion,
        digest,
        publisherId: "example.publisher",
        manifest: {
          ...validPluginManifest(),
          packageId: extension.packageId,
          version: extension.packageVersion,
          publisher: { ...validPluginManifest().publisher, id: "example.publisher" },
          runtime: { ...validPluginManifest().runtime, entry: "dist/index.js" },
          nodes: [{ ...validPluginManifest().nodes[0], nodeType: extension.nodeType, permissions: ["media.read"] }],
          integrity: { digest },
        },
        pluginArchive: frozenPlugin.package,
      }) },
      companyPluginProjectGrant: { findFirst: vi.fn().mockResolvedValue({
        id: projectGrantId,
        installationId: "c".repeat(32),
        installationVersionId: "d".repeat(32),
        projectId: "project_1",
        permissions: ["media.read"],
        status: "active",
      }) },
      automationGrant: { findMany: vi.fn().mockResolvedValue([]) },
      approvalRequest: { findMany: vi.fn() },
      orchestrationAggregateSequence: { upsert: vi.fn().mockResolvedValue({ sequence: 1 }) },
      orchestrationEvent: { create: vi.fn() },
      outboxMessage: { create: vi.fn() },
      $transaction: vi.fn(),
    };
    db.$transaction.mockImplementation((callback) => callback(db));

    const candidates = await loadReadyLoopNodes(
      10,
      new Date("2026-10-21T04:00:00.000Z"),
      db as never,
    );

    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({
      nodeKey: "trim",
      localExecutionReadiness: { ready: false, reason: "plugin_scan_pending" },
      configurationRecipientUserId: "user_owner",
    });
    expect(candidates[0]?.localExecutionReadiness?.configurationVersion).toMatch(/^configuration:/u);
    expect(candidates[0]?.agentProfileId).toBe("profile_worker_identity");
  });
});

describe("evaluateLocalExecutionReadiness", () => {
  const readyInput = {
    binding: {
      id: "binding_1",
      version: 3,
      allowedAgentProfileIds: ["profile_codex"],
      allowedProviders: ["codex"],
    },
    profile: { id: "profile_codex", provider: "codex", status: "active" },
    adapterRegistered: true,
    worker: {
      id: "local-worker:device_1",
      localDeviceId: "device_1",
      status: "online",
      version: 4,
      lastHeartbeatAt: new Date("2026-07-31T01:59:30.000Z"),
      providers: ["codex"],
    },
    runtime: {
      id: "runtime_1",
      localDeviceId: "device_1",
      provider: "codex",
      status: "ready",
      version: 2,
    },
    workspace: {
      id: "workspace_1",
      projectId: "project_1",
      localDeviceId: "device_1",
      status: "ready",
      configurationVersion: 5,
    },
    grant: {
      id: "grant_1",
      status: "active",
      version: 1,
      workspaceBindingIds: ["workspace_1"],
      agentProfileIds: ["profile_codex"],
      providers: ["codex"],
      deviceIds: ["device_1"],
      workerIds: ["local-worker:device_1"],
    },
    projectId: "project_1",
    now: new Date("2026-07-31T02:00:00.000Z"),
    workerHeartbeatTimeoutMs: 60_000,
  } as const;

  it("returns stable ordered reasons before any local lease can be created", () => {
    expect(evaluateLocalExecutionReadiness({
      ...readyInput,
      binding: { ...readyInput.binding, allowedProviders: ["claude"] },
      workspace: null,
    })).toMatchObject({ ready: false, reason: "provider_not_allowed" });
    expect(evaluateLocalExecutionReadiness({
      ...readyInput,
      workspace: null,
    })).toMatchObject({ ready: false, reason: "workspace_missing" });
    expect(evaluateLocalExecutionReadiness({
      ...readyInput,
      runtime: { ...readyInput.runtime, status: "unauthenticated" as const },
    })).toMatchObject({ ready: false, reason: "runtime_unauthenticated" });
    expect(evaluateLocalExecutionReadiness(readyInput)).toMatchObject({
      ready: true,
      reason: null,
      configurationVersion: expect.stringMatching(/^configuration:[a-f0-9]{64}$/u),
    });
    expect(evaluateLocalExecutionReadiness({ ...readyInput, grant: null })).toMatchObject({
      ready: true,
      reason: null,
    });
  });

  it("changes the configuration version when a same-version runtime binding is replaced", () => {
    const original = evaluateLocalExecutionReadiness(readyInput);
    const replaced = evaluateLocalExecutionReadiness({
      ...readyInput,
      runtime: { ...readyInput.runtime, id: "runtime_replacement" },
    });

    expect(replaced.configurationVersion).not.toBe(original.configurationVersion);
  });

  it("accepts every registered harness provider", () => {
    for (const provider of ["codex", "deepseek", "claude"] as const) {
      expect(evaluateLocalExecutionReadiness({
        ...readyInput,
        binding: {
          ...readyInput.binding,
          allowedAgentProfileIds: [`profile_${provider}`],
          allowedProviders: [provider],
        },
        profile: { id: `profile_${provider}`, provider, status: "active" },
        worker: { ...readyInput.worker, providers: [provider] },
        runtime: { ...readyInput.runtime, provider },
        grant: {
          ...readyInput.grant,
          agentProfileIds: [`profile_${provider}`],
          providers: [provider],
        },
      })).toMatchObject({ ready: true, reason: null });
    }
  });
});

describe("resumeWaitingConfigurationNodes", () => {
  it("keeps the same activation waiting until readiness changes, then marks it ready once", async () => {
    const candidate = {
      loopRunId: "loop_run_1",
      projectId: "project_1",
      nodeRunId: "node_run_1",
      nodeRunVersion: 2,
      activationNo: 1,
      waitingReason: "workspace_missing",
      configurationVersion: "configuration:old",
    };
    const resume = vi.fn().mockResolvedValue({ status: "ready", nodeRunVersion: 3 });
    const evaluate = vi.fn()
      .mockResolvedValueOnce({
        recipientUserId: "user_1",
        readiness: {
          ready: false,
          reason: "workspace_missing",
          configurationVersion: "configuration:old",
          evidence: { bindingId: "binding_1", bindingVersion: 3 },
        },
      })
      .mockResolvedValueOnce({
        recipientUserId: "user_1",
        readiness: {
          ready: true,
          reason: null,
          configurationVersion: "configuration:new",
          evidence: { bindingId: "binding_1", bindingVersion: 3 },
        },
      });
    const loadWaiting = vi.fn().mockResolvedValue([candidate]);

    await expect(resumeWaitingConfigurationNodes({
      limit: 10,
      now: new Date("2026-07-31T02:00:00.000Z"),
      loadWaiting,
      evaluate,
      resume,
    })).resolves.toEqual({ scanned: 1, resumed: 0, refreshed: 0, contended: 0 });
    await expect(resumeWaitingConfigurationNodes({
      limit: 10,
      now: new Date("2026-07-31T02:00:10.000Z"),
      loadWaiting,
      evaluate,
      resume,
    })).resolves.toEqual({ scanned: 1, resumed: 1, refreshed: 0, contended: 0 });

    expect(resume).toHaveBeenCalledOnce();
    expect(resume).toHaveBeenCalledWith(expect.objectContaining({
      loopRunId: "loop_run_1",
      nodeRunId: "node_run_1",
      nodeRunVersion: 2,
    }));
  });

  it("refreshes a changed blocking configuration but skips an unchanged wait", async () => {
    const candidate = {
      loopRunId: "loop_run_1",
      projectId: "project_1",
      nodeRunId: "node_run_1",
      nodeRunVersion: 2,
      activationNo: 1,
      waitingReason: "workspace_missing",
      configurationVersion: "configuration:old",
    };
    const waitForConfiguration = vi.fn().mockResolvedValue({
      status: "waiting_configuration",
      nodeRunVersion: 3,
    });
    const evaluate = vi.fn()
      .mockResolvedValueOnce({
        recipientUserId: "user_1",
        readiness: {
          ready: false,
          reason: "runtime_missing",
          configurationVersion: "configuration:new",
          evidence: { bindingId: "binding_1", bindingVersion: 3 },
        },
      })
      .mockResolvedValueOnce({
        recipientUserId: "user_1",
        readiness: {
          ready: false,
          reason: "workspace_missing",
          configurationVersion: "configuration:old",
          evidence: { bindingId: "binding_1", bindingVersion: 3 },
        },
      });
    const loadWaiting = vi.fn().mockResolvedValue([candidate]);

    await expect(resumeWaitingConfigurationNodes({
      limit: 10,
      now: new Date("2026-07-31T02:00:00.000Z"),
      loadWaiting,
      evaluate,
      resume: vi.fn(),
      waitForConfiguration,
    })).resolves.toEqual({ scanned: 1, resumed: 0, refreshed: 1, contended: 0 });
    await expect(resumeWaitingConfigurationNodes({
      limit: 10,
      now: new Date("2026-07-31T02:00:10.000Z"),
      loadWaiting,
      evaluate,
      resume: vi.fn(),
      waitForConfiguration,
    })).resolves.toEqual({ scanned: 1, resumed: 0, refreshed: 0, contended: 0 });

    expect(waitForConfiguration).toHaveBeenCalledOnce();
    expect(waitForConfiguration).toHaveBeenCalledWith(expect.objectContaining({
      nodeRunId: "node_run_1",
      nodeRunVersion: 2,
      waitingReason: "runtime_missing",
      configurationVersion: "configuration:new",
    }));
  });

  it("counts stale resume and refresh races without failing the recovery scan", async () => {
    const staleLease = Object.assign(new Error("stale"), { code: "stale_lease" });
    const readyCandidate = {
      loopRunId: "loop_run_ready",
      projectId: "project_1",
      nodeRunId: "node_run_ready",
      nodeRunVersion: 2,
      activationNo: 1,
      waitingReason: "workspace_missing",
      configurationVersion: "configuration:old",
    };
    const changedCandidate = {
      ...readyCandidate,
      loopRunId: "loop_run_changed",
      nodeRunId: "node_run_changed",
    };

    await expect(resumeWaitingConfigurationNodes({
      limit: 10,
      now: new Date("2026-07-31T02:00:00.000Z"),
      loadWaiting: vi.fn().mockResolvedValue([readyCandidate, changedCandidate]),
      evaluate: vi.fn()
        .mockResolvedValueOnce({
          recipientUserId: "user_1",
          readiness: {
            ready: true,
            reason: null,
            configurationVersion: "configuration:ready",
            evidence: { bindingId: "binding_1", bindingVersion: 3 },
          },
        })
        .mockResolvedValueOnce({
          recipientUserId: "user_1",
          readiness: {
            ready: false,
            reason: "runtime_missing",
            configurationVersion: "configuration:new",
            evidence: { bindingId: "binding_1", bindingVersion: 3 },
          },
        }),
      resume: vi.fn().mockRejectedValue(staleLease),
      waitForConfiguration: vi.fn().mockRejectedValue(staleLease),
    })).resolves.toEqual({ scanned: 2, resumed: 0, refreshed: 0, contended: 2 });
  });
});

describe("loadWaitingConfigurationCandidates", () => {
  it("loads graph nodes waiting on local configuration from every Project", async () => {
    const findMany = vi.fn().mockResolvedValue([{
      id: "node_run_1",
      loopRunId: "loop_run_1",
      activationNo: 1,
      version: 2,
      waitingReason: "workspace_missing",
      readinessEvidence: { configurationVersion: "configuration:old" },
      loopRun: { projectId: "project_1" },
    }]);

    await expect(loadWaitingConfigurationCandidates(10, {
      loopNodeRun: { findMany },
    } as never)).resolves.toEqual([{
      loopRunId: "loop_run_1",
      projectId: "project_1",
      nodeRunId: "node_run_1",
      nodeRunVersion: 2,
      activationNo: 1,
      waitingReason: "workspace_missing",
      configurationVersion: "configuration:old",
    }]);

    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        status: "waiting_configuration",
        loopRun: {
          engineKind: "graph_v1",
          status: "waiting",
        },
      },
      take: 10,
    }));
  });
});

describe("loadPersistedLocalExecutionReadiness", () => {
  it("assembles redacted current device facts from the immutable binding snapshot", async () => {
    const findWorkers = vi.fn().mockResolvedValue([{
      id: "local-worker:device_1",
      localDeviceId: "device_1",
      status: "online",
      version: 4,
      lastHeartbeatAt: new Date("2026-07-31T01:59:30.000Z"),
      capabilities: ["workspace", "commands", "codex"],
      localDevice: { userId: "user_owner", status: "authorized" },
    }]);
    const db = {
      loopNodeRun: { findUnique: vi.fn().mockResolvedValue({
        id: "node_run_1",
        loopRunId: "loop_run_1",
        nodeKey: "code",
        loopRun: {
          projectId: "project_1",
          bindingSnapshot: {
            id: "binding_1",
            version: 3,
            createdByUserId: "user_owner",
            allowedAgentProfileIds: ["profile_codex"],
            allowedProviders: ["codex"],
          },
          grantSnapshot: { automationGrantIds: ["grant_1"] },
          project: { spaceId: "space_1", ownerType: "personal", ownerUserId: "user_owner", companyId: null },
        },
      }) },
      agentProfile: { findFirst: vi.fn().mockResolvedValue({ id: "profile_codex", provider: "codex", status: "active" }) },
      agentWorker: { findMany: findWorkers },
      deviceAgentRuntimeProfile: { findFirst: vi.fn().mockResolvedValue({
        id: "runtime_1", localDeviceId: "device_1", provider: "codex", status: "ready", version: 2,
      }) },
      projectDeviceWorkspace: { findFirst: vi.fn().mockResolvedValue({
        id: "workspace_1", projectId: "project_1", localDeviceId: "device_1", status: "ready", configurationVersion: 5,
      }) },
      automationGrant: { findMany: vi.fn().mockResolvedValue([{
        id: "grant_1",
        status: "active",
        version: 1,
        expiresAt: null,
        revokedAt: null,
        scope: {
          workspaceBindingIds: ["workspace_1"],
          agentProfileIds: ["profile_codex"],
          providers: ["codex"],
          deviceIds: ["device_1"],
          workerIds: ["local-worker:device_1"],
        },
      }]) },
    };

    await expect(loadPersistedLocalExecutionReadiness({
      loopRunId: "loop_run_1",
      nodeRunId: "node_run_1",
      now: new Date("2026-07-31T02:00:00.000Z"),
    }, db as never)).resolves.toMatchObject({
      recipientUserId: "user_owner",
      readiness: {
        ready: true,
        reason: null,
        evidence: {
          bindingId: "binding_1",
          agentProfileId: "profile_codex",
          workerId: "local-worker:device_1",
          runtimeProfileId: "runtime_1",
          workspaceBindingId: "workspace_1",
          automationGrantId: "grant_1",
        },
      },
    });
    expect(JSON.stringify(await loadPersistedLocalExecutionReadiness({
      loopRunId: "loop_run_1",
      nodeRunId: "node_run_1",
      now: new Date("2026-07-31T02:00:00.000Z"),
    }, db as never))).not.toContain("/Users/");
    expect(findWorkers.mock.calls[0]?.[0]?.where).not.toHaveProperty("spaceId");
  });

  it("treats a complete immutable Linux Worker configuration as dispatchable without a Desktop device", async () => {
    const findWorkers = vi.fn();
    const db = {
      loopNodeRun: { findUnique: vi.fn().mockResolvedValue({
        id: "node_run_1",
        loopRunId: "loop_run_1",
        nodeKey: "code",
        loopRun: {
          projectId: "project_1",
          bindingSnapshot: {
            id: "binding_1",
            version: 3,
            createdByUserId: "user_owner",
            allowedAgentProfileIds: ["profile_codex"],
            allowedProviders: ["codex"],
            workerExecution: {
              workerPoolId: "a".repeat(32),
              workerRepositoryUrl: "https://github.com/humanthread/disaster.git",
              workerBranchPolicy: { allowedBranches: ["main"] },
              workerStageConfigurations: {
                code: { siteId: "b".repeat(32), model: "configured-model", reasoningEffort: "high" },
              },
            },
          },
          grantSnapshot: { automationGrantIds: [] },
          project: { spaceId: "space_1", ownerType: "personal", ownerUserId: "user_owner", companyId: null },
        },
      }) },
      agentProfile: { findFirst: vi.fn().mockResolvedValue({ id: "profile_codex", provider: "codex", status: "active" }) },
      workerPool: { findFirst: vi.fn().mockResolvedValue({
        id: "a".repeat(32),
        status: "active",
        maxConcurrentRuns: 2,
        sessions: [{ requestedConcurrency: 2, lastSeenAt: new Date("2026-08-23T07:59:30.000Z"), linuxRuns: [] }],
      }) },
      agentWorker: { findMany: findWorkers },
      deviceAgentRuntimeProfile: { findFirst: vi.fn() },
      projectDeviceWorkspace: { findFirst: vi.fn() },
      automationGrant: { findMany: vi.fn() },
    };

    await expect(loadPersistedLocalExecutionReadiness({
      loopRunId: "loop_run_1",
      nodeRunId: "node_run_1",
      now: new Date("2026-08-23T08:00:00.000Z"),
    }, db as never)).resolves.toMatchObject({
      recipientUserId: "user_owner",
      readiness: {
        ready: true,
        reason: null,
        evidence: { agentProfileId: "profile_codex", provider: null, workerId: `linux-pool:${"a".repeat(32)}` },
      },
    });
    expect(findWorkers).not.toHaveBeenCalled();
    expect(db.agentProfile.findFirst).not.toHaveBeenCalled();
  });

  it("holds a Linux extension until its frozen package scan passes, then becomes dispatchable", async () => {
    const digest = `sha256:${"a".repeat(64)}`;
    const packageVersionId = "e".repeat(32);
    const projectGrantId = "b".repeat(32);
    const publishedGraph = {
      schemaVersion: 1 as const,
      inputSchema: { type: "object" },
      outputSchema: { type: "object" },
      limits: { maxStages: 3, maxRepeatCount: 1 },
      nodes: [
        {
          key: "work",
          type: "extension_action" as const,
          label: "Trim video",
          executionTarget: "worker" as const,
          packageId: "io.humanthread.examples.video-trim",
          packageVersion: "0.1.0",
          packageDigest: digest,
          nodeType: "video.trim@1",
          projectGrantId,
          config: {},
          offlinePolicy: "online_required" as const,
        },
        { key: "end", type: "end" as const, label: "End", offlinePolicy: "online_required" as const },
      ],
      edges: [
        { id: "work-end", source: "work", target: "end", kind: "normal" as const, outcome: "success" as const },
      ],
    };
    const row = {
      id: "node_run_1",
      loopRunId: "loop_run_1",
      nodeKey: "work",
      loopRun: {
        projectId: "project_1",
        loopVersionId: "version_1",
        runGraphSnapshot: null,
        loopVersion: { id: "version_1", graph: publishedGraph },
        executionSnapshot: {
          target: { type: "linux_worker_pool", workerPoolId: "a".repeat(32), poolDisplayName: "yunmeng" },
          plugin: {
            installationId: "c".repeat(32),
            installationVersionId: "d".repeat(32),
            packageVersionId,
            packageId: "io.humanthread.examples.video-trim",
            version: "0.1.0",
            digest,
            publisherId: "example.publisher",
            nodeType: "video.trim@1",
            entry: "dist/index.js",
            permissions: ["media.read"],
            credentialScopes: [],
            projectGrantId,
            networkPolicy: "none",
            package: {
              objectKey: `plugin-packages/${packageVersionId}.htplugin`,
              sizeBytes: 4096,
              archiveSha256: "b".repeat(64),
              provider: "s3",
              scanStatus: "pending_scan",
              expiresAt: "2026-08-23T08:01:00.000Z",
            },
          },
        },
        bindingSnapshot: {
          id: "binding_1",
          version: 3,
          createdByUserId: "user_owner",
          allowedAgentProfileIds: ["profile_codex"],
          allowedProviders: ["codex"],
          workerExecution: {
            workerPoolId: "a".repeat(32),
            workerRepositoryUrl: "https://github.com/humanthread/disaster.git",
            workerBranchPolicy: { allowedBranches: ["main"] },
            workerStageConfigurations: {
              work: { siteId: "b".repeat(32), model: "configured-model", reasoningEffort: "high" },
            },
          },
        },
        grantSnapshot: { automationGrantIds: [] },
        project: { spaceId: "space_1", ownerType: "company", ownerUserId: null, companyId: "company_1" },
      },
    };
    const packageRow = {
      companyId: "company_1",
      packageId: "io.humanthread.examples.video-trim",
      version: "0.1.0",
      digest,
      publisherId: "example.publisher",
      manifest: {
        packageId: "io.humanthread.examples.video-trim",
        version: "0.1.0",
        publisher: { id: "example.publisher" },
        runtime: { kind: "worker_process" },
        nodes: [{ executionTarget: "worker", nodeType: "video.trim@1", permissions: ["media.read"] }],
      },
      objectKey: `plugin-packages/${packageVersionId}.htplugin`,
      sizeBytes: 4096,
      archiveSha256: "b".repeat(64),
      provider: "s3",
      scanStatus: "pending_scan",
    };
    const db = {
      loopNodeRun: { findUnique: vi.fn().mockResolvedValue(row) },
      workerPool: { findFirst: vi.fn().mockResolvedValue({
        id: "a".repeat(32),
        status: "active",
        maxConcurrentRuns: 2,
        sessions: [{ requestedConcurrency: 2, lastSeenAt: new Date("2026-08-23T07:59:30.000Z"), linuxRuns: [] }],
      }) },
      companyPluginInstallation: { findFirst: vi.fn().mockResolvedValue({
        id: "c".repeat(32),
        companyId: "company_1",
        packageId: packageRow.packageId,
        status: "enabled",
        packageVersionId,
      }) },
      companyPluginInstallationVersion: { findFirst: vi.fn().mockResolvedValue({
        id: "d".repeat(32),
        installationId: "c".repeat(32),
        packageVersionId,
        status: "active",
      }) },
      pluginPackageVersion: { findUnique: vi.fn().mockResolvedValue(packageRow) },
      companyPluginProjectGrant: { findFirst: vi.fn().mockResolvedValue({
        id: projectGrantId,
        installationId: "c".repeat(32),
        installationVersionId: "d".repeat(32),
        projectId: "project_1",
        permissions: ["media.read"],
        status: "active",
      }) },
      agentProfile: { findFirst: vi.fn() },
      agentWorker: { findMany: vi.fn() },
      deviceAgentRuntimeProfile: { findFirst: vi.fn() },
      projectDeviceWorkspace: { findFirst: vi.fn() },
      automationGrant: { findMany: vi.fn() },
    };

    const resolvePluginFacts = vi.fn()
      .mockResolvedValueOnce({
        projectId: "project_1",
        projectGrantId,
        packageId: packageRow.packageId,
        version: packageRow.version,
        digest,
        nodeType: "video.trim@1",
        publisherId: "example.publisher",
        entry: "dist/index.js",
        permissions: ["media.read"],
        networkPolicy: "none",
        pluginPackage: { scanStatus: "pending_scan" },
      })
      .mockResolvedValueOnce({
        projectId: "project_1",
        projectGrantId,
        packageId: packageRow.packageId,
        version: packageRow.version,
        digest,
        nodeType: "video.trim@1",
        publisherId: "example.publisher",
        entry: "dist/index.js",
        permissions: ["media.read"],
        networkPolicy: "none",
        pluginPackage: { scanStatus: "passed" },
      });

    const pending = await loadPersistedLocalExecutionReadiness({
      loopRunId: "loop_run_1",
      nodeRunId: "node_run_1",
      now: new Date("2026-08-23T08:00:00.000Z"),
      resolvePluginFacts,
    }, db as never);
    expect(pending).toMatchObject({
      readiness: { ready: false, reason: "plugin_scan_pending" },
    });

    const passed = await loadPersistedLocalExecutionReadiness({
      loopRunId: "loop_run_1",
      nodeRunId: "node_run_1",
      now: new Date("2026-08-23T08:00:00.000Z"),
      resolvePluginFacts,
    }, db as never);
    expect(passed).toMatchObject({
      readiness: { ready: true, reason: null },
    });
    expect(passed.readiness.configurationVersion).not.toBe(pending.readiness.configurationVersion);
    expect(resolvePluginFacts).toHaveBeenNthCalledWith(1, expect.objectContaining({
      companyId: "company_1",
      packageId: packageRow.packageId,
      version: packageRow.version,
      digest,
      nodeType: "video.trim@1",
      projectGrantId,
    }), expect.any(Date));
  });

  it("fails closed when an extension snapshot carries a malformed frozen plugin", async () => {
    const db = {
      loopNodeRun: { findUnique: vi.fn().mockResolvedValue({
        id: "node_run_1",
        loopRunId: "loop_run_1",
        nodeKey: "work",
        loopRun: {
          projectId: "project_1",
          executionSnapshot: {
            target: { type: "linux_worker_pool", workerPoolId: "a".repeat(32), poolDisplayName: "yunmeng" },
            plugin: { packageId: "broken" },
          },
          bindingSnapshot: {
            id: "binding_1",
            version: 3,
            createdByUserId: "user_owner",
            allowedAgentProfileIds: ["profile_codex"],
            allowedProviders: ["codex"],
            workerExecution: {
              workerPoolId: "a".repeat(32),
              workerRepositoryUrl: "https://github.com/humanthread/disaster.git",
              workerBranchPolicy: { allowedBranches: ["main"] },
              workerStageConfigurations: {
                work: { siteId: "b".repeat(32), model: "configured-model", reasoningEffort: "high" },
              },
            },
          },
          grantSnapshot: { automationGrantIds: [] },
          project: { spaceId: "space_1", ownerType: "company", ownerUserId: null, companyId: "company_1" },
        },
      }) },
      workerPool: { findFirst: vi.fn().mockResolvedValue({
        id: "a".repeat(32),
        status: "active",
        maxConcurrentRuns: 2,
        sessions: [{ requestedConcurrency: 2, lastSeenAt: new Date("2026-08-23T07:59:30.000Z"), linuxRuns: [] }],
      }) },
      agentProfile: { findFirst: vi.fn() },
      agentWorker: { findMany: vi.fn() },
      deviceAgentRuntimeProfile: { findFirst: vi.fn() },
      projectDeviceWorkspace: { findFirst: vi.fn() },
      automationGrant: { findMany: vi.fn() },
    };
    const resolvePluginFacts = vi.fn();

    await expect(loadPersistedLocalExecutionReadiness({
      loopRunId: "loop_run_1",
      nodeRunId: "node_run_1",
      now: new Date("2026-08-23T08:00:00.000Z"),
      resolvePluginFacts,
    }, db as never)).resolves.toMatchObject({
      readiness: { ready: false, reason: "plugin_installation_unavailable" },
    });
    expect(resolvePluginFacts).not.toHaveBeenCalled();
  });

  it("fails closed when an extension NodeRun has no frozen plugin grant", async () => {
    const digest = `sha256:${"a".repeat(64)}`;
    const publishedGraph = {
      schemaVersion: 1 as const,
      inputSchema: { type: "object" },
      outputSchema: { type: "object" },
      limits: { maxStages: 3, maxRepeatCount: 1 },
      nodes: [
        {
          key: "work",
          type: "extension_action" as const,
          label: "Trim video",
          executionTarget: "worker" as const,
          packageId: "io.humanthread.examples.video-trim",
          packageVersion: "0.1.0",
          packageDigest: digest,
          nodeType: "video.trim@1",
          projectGrantId: "b".repeat(32),
          config: {},
          offlinePolicy: "online_required" as const,
        },
        { key: "end", type: "end" as const, label: "End", offlinePolicy: "online_required" as const },
      ],
      edges: [
        { id: "work-end", source: "work", target: "end", kind: "normal" as const, outcome: "success" as const },
      ],
    };
    const db = {
      loopNodeRun: { findUnique: vi.fn().mockResolvedValue({
        id: "node_run_1",
        loopRunId: "loop_run_1",
        nodeKey: "work",
        loopRun: {
          projectId: "project_1",
          loopVersionId: "version_1",
          runGraphSnapshot: null,
          loopVersion: { id: "version_1", graph: publishedGraph },
          executionSnapshot: {
            target: { type: "linux_worker_pool", workerPoolId: "a".repeat(32), poolDisplayName: "yunmeng" },
          },
          bindingSnapshot: {
            id: "binding_1",
            version: 3,
            createdByUserId: "user_owner",
            allowedAgentProfileIds: ["profile_codex"],
            allowedProviders: ["codex"],
            workerExecution: {
              workerPoolId: "a".repeat(32),
              workerRepositoryUrl: "https://github.com/humanthread/disaster.git",
              workerBranchPolicy: { allowedBranches: ["main"] },
              workerStageConfigurations: {
                code: { siteId: "b".repeat(32), model: "configured-model", reasoningEffort: "high" },
              },
            },
          },
          grantSnapshot: { automationGrantIds: [] },
          project: { spaceId: "space_1", ownerType: "company", ownerUserId: null, companyId: "company_1" },
        },
      }) },
      workerPool: { findFirst: vi.fn().mockResolvedValue({
        id: "a".repeat(32),
        status: "active",
        maxConcurrentRuns: 2,
        sessions: [{ requestedConcurrency: 2, lastSeenAt: new Date("2026-08-23T07:59:30.000Z"), linuxRuns: [] }],
      }) },
      agentProfile: { findFirst: vi.fn() },
      agentWorker: { findMany: vi.fn() },
      deviceAgentRuntimeProfile: { findFirst: vi.fn() },
      projectDeviceWorkspace: { findFirst: vi.fn() },
      automationGrant: { findMany: vi.fn() },
    };
    const resolvePluginFacts = vi.fn();

    await expect(loadPersistedLocalExecutionReadiness({
      loopRunId: "loop_run_1",
      nodeRunId: "node_run_1",
      now: new Date("2026-08-23T08:00:00.000Z"),
      resolvePluginFacts,
    }, db as never)).resolves.toMatchObject({
      readiness: { ready: false, reason: "plugin_grant_missing" },
    });
    expect(resolvePluginFacts).not.toHaveBeenCalled();
  });

  it("fails closed when an extension NodeRun belongs to a personal project", async () => {
    const digest = `sha256:${"a".repeat(64)}`;
    const packageVersionId = "e".repeat(32);
    const projectGrantId = "b".repeat(32);
    const publishedGraph = {
      schemaVersion: 1 as const,
      inputSchema: { type: "object" },
      outputSchema: { type: "object" },
      limits: { maxStages: 3, maxRepeatCount: 1 },
      nodes: [
        {
          key: "work",
          type: "extension_action" as const,
          label: "Trim video",
          executionTarget: "worker" as const,
          packageId: "io.humanthread.examples.video-trim",
          packageVersion: "0.1.0",
          packageDigest: digest,
          nodeType: "video.trim@1",
          projectGrantId,
          config: {},
          offlinePolicy: "online_required" as const,
        },
        { key: "end", type: "end" as const, label: "End", offlinePolicy: "online_required" as const },
      ],
      edges: [
        { id: "work-end", source: "work", target: "end", kind: "normal" as const, outcome: "success" as const },
      ],
    };
    const db = {
      loopNodeRun: { findUnique: vi.fn().mockResolvedValue({
        id: "node_run_1",
        loopRunId: "loop_run_1",
        nodeKey: "work",
        loopRun: {
          projectId: "project_1",
          loopVersionId: "version_1",
          runGraphSnapshot: null,
          loopVersion: { id: "version_1", graph: publishedGraph },
          executionSnapshot: {
            target: { type: "linux_worker_pool", workerPoolId: "a".repeat(32), poolDisplayName: "yunmeng" },
            plugin: {
              installationId: "c".repeat(32),
              installationVersionId: "d".repeat(32),
              packageVersionId,
              packageId: "io.humanthread.examples.video-trim",
              version: "0.1.0",
              digest,
              publisherId: "example.publisher",
              nodeType: "video.trim@1",
              entry: "dist/index.js",
              permissions: ["media.read"],
              credentialScopes: [],
              networkPolicy: "none",
              projectGrantId,
              package: {
                objectKey: `plugin-packages/${packageVersionId}.htplugin`,
                sizeBytes: 4096,
                archiveSha256: "b".repeat(64),
                provider: "s3",
                scanStatus: "passed",
                expiresAt: "2026-08-23T08:01:00.000Z",
              },
            },
          },
          bindingSnapshot: {
            id: "binding_1",
            version: 3,
            createdByUserId: "user_owner",
            allowedAgentProfileIds: ["profile_codex"],
            allowedProviders: ["codex"],
            workerExecution: {
              workerPoolId: "a".repeat(32),
              workerRepositoryUrl: "https://github.com/humanthread/disaster.git",
              workerBranchPolicy: { allowedBranches: ["main"] },
              workerStageConfigurations: {
                code: { siteId: "b".repeat(32), model: "configured-model", reasoningEffort: "high" },
              },
            },
          },
          grantSnapshot: { automationGrantIds: [] },
          project: { spaceId: "space_1", ownerType: "personal", ownerUserId: "user_owner", companyId: null },
        },
      }) },
      workerPool: { findFirst: vi.fn().mockResolvedValue({
        id: "a".repeat(32),
        status: "active",
        maxConcurrentRuns: 2,
        sessions: [{ requestedConcurrency: 2, lastSeenAt: new Date("2026-08-23T07:59:30.000Z"), linuxRuns: [] }],
      }) },
      companyPluginInstallation: { findFirst: vi.fn() },
      companyPluginInstallationVersion: { findFirst: vi.fn() },
      pluginPackageVersion: { findUnique: vi.fn() },
      companyPluginProjectGrant: { findFirst: vi.fn() },
      agentProfile: { findFirst: vi.fn() },
      agentWorker: { findMany: vi.fn() },
      deviceAgentRuntimeProfile: { findFirst: vi.fn() },
      projectDeviceWorkspace: { findFirst: vi.fn() },
      automationGrant: { findMany: vi.fn() },
    };
    const resolvePluginFacts = vi.fn();

    await expect(loadPersistedLocalExecutionReadiness({
      loopRunId: "loop_run_1",
      nodeRunId: "node_run_1",
      now: new Date("2026-08-23T08:00:00.000Z"),
      resolvePluginFacts,
    }, db as never)).resolves.toMatchObject({
      readiness: { ready: false, reason: "plugin_grant_missing" },
    });
    expect(resolvePluginFacts).not.toHaveBeenCalled();
  });

  it("does not hold dispatch merely because the platform has not verified the repository", async () => {
    const db = {
      loopNodeRun: { findUnique: vi.fn().mockResolvedValue({
        id: "node_run_1",
        loopRunId: "loop_run_1",
        nodeKey: "code",
        loopRun: {
          projectId: "project_1",
          executionSnapshot: {
            target: { type: "linux_worker_pool", workerPoolId: "a".repeat(32), poolDisplayName: "yunmeng" },
          },
          bindingSnapshot: {
            id: "binding_1",
            version: 3,
            createdByUserId: "user_owner",
            allowedAgentProfileIds: ["profile_codex"],
            allowedProviders: ["codex"],
            workerExecution: {
              workerPoolId: "a".repeat(32),
              workerRepositoryUrl: "https://github.com/humanthread/disaster.git",
              workerBranchPolicy: { allowedBranches: ["main"] },
              workerStageConfigurations: {
                code: { siteId: "b".repeat(32), model: "configured-model", reasoningEffort: "high" },
              },
            },
          },
          grantSnapshot: { automationGrantIds: [] },
          project: {
            spaceId: "space_1",
            ownerType: "personal",
            ownerUserId: "user_owner",
            companyId: null,
            repositoryConfiguration: {
              schemaVersion: 1,
              provider: "github",
              creationMode: "existing",
              privateBaseUrl: null,
              privateWebUrl: null,
              privateTokenHelpUrl: null,
              authMode: "project_token",
              verification: {
                status: "pending_verification",
                verifiedAt: null,
                defaultBranch: null,
                headSha: null,
                failureCode: null,
                apiChecked: false,
              },
            },
          },
        },
      }) },
      workerPool: { findFirst: vi.fn().mockResolvedValue({
        id: "a".repeat(32),
        status: "active",
        maxConcurrentRuns: 2,
        sessions: [{ requestedConcurrency: 2, lastSeenAt: new Date("2026-08-23T07:59:30.000Z"), linuxRuns: [] }],
      }) },
      agentProfile: { findFirst: vi.fn() },
      agentWorker: { findMany: vi.fn() },
      deviceAgentRuntimeProfile: { findFirst: vi.fn() },
      projectDeviceWorkspace: { findFirst: vi.fn() },
      automationGrant: { findMany: vi.fn() },
    };

    await expect(loadPersistedLocalExecutionReadiness({
      loopRunId: "loop_run_1",
      nodeRunId: "node_run_1",
      now: new Date("2026-08-23T08:00:00.000Z"),
    }, db as never)).resolves.toMatchObject({
      readiness: { ready: true, reason: null },
    });
  });

  it("still holds dispatch when the stored repository configuration is malformed", async () => {
    const db = {
      loopNodeRun: { findUnique: vi.fn().mockResolvedValue({
        id: "node_run_1",
        loopRunId: "loop_run_1",
        nodeKey: "code",
        loopRun: {
          projectId: "project_1",
          taskId: null,
          executionSnapshot: null,
          bindingSnapshot: {
            id: "binding_1",
            version: 3,
            createdByUserId: "user_owner",
            allowedAgentProfileIds: ["profile_codex"],
            allowedProviders: ["codex"],
            workerExecution: {
              workerPoolId: "a".repeat(32),
              workerRepositoryUrl: "https://github.com/humanthread/disaster.git",
              workerBranchPolicy: { allowedBranches: ["main"] },
              workerStageConfigurations: {
                code: { siteId: "b".repeat(32), model: "configured-model", reasoningEffort: "high" },
              },
            },
          },
          grantSnapshot: { automationGrantIds: [] },
          project: {
            spaceId: "space_1",
            ownerType: "personal",
            ownerUserId: "user_owner",
            companyId: null,
            repositoryConfiguration: { schemaVersion: 1 },
          },
        },
      }) },
      workerPool: { findFirst: vi.fn().mockResolvedValue({
        id: "a".repeat(32),
        status: "active",
        maxConcurrentRuns: 2,
        sessions: [{ requestedConcurrency: 2, lastSeenAt: new Date("2026-08-23T07:59:30.000Z"), linuxRuns: [] }],
      }) },
      agentProfile: { findFirst: vi.fn() },
      agentWorker: { findMany: vi.fn() },
      deviceAgentRuntimeProfile: { findFirst: vi.fn() },
      projectDeviceWorkspace: { findFirst: vi.fn() },
      automationGrant: { findMany: vi.fn() },
    };

    await expect(loadPersistedLocalExecutionReadiness({
      loopRunId: "loop_run_1",
      nodeRunId: "node_run_1",
      now: new Date("2026-08-23T08:00:00.000Z"),
    }, db as never)).resolves.toMatchObject({
      readiness: { ready: false, reason: "repository_credential_unverified" },
    });
  });

  it("holds a Linux Worker assignment until the binding allows an audit Agent Profile", async () => {
    const db = {
      loopNodeRun: { findUnique: vi.fn().mockResolvedValue({
        id: "node_run_1",
        loopRunId: "loop_run_1",
        nodeKey: "code",
        loopRun: {
          projectId: "project_1",
          bindingSnapshot: {
            id: "binding_1",
            version: 3,
            createdByUserId: "user_owner",
            allowedAgentProfileIds: [],
            allowedProviders: [],
            workerExecution: {
              workerPoolId: "a".repeat(32),
              workerRepositoryUrl: "https://github.com/humanthread/disaster.git",
              workerBranchPolicy: { allowedBranches: ["main"] },
              workerStageConfigurations: {
                code: { siteId: "b".repeat(32), model: "configured-model", reasoningEffort: "high" },
              },
            },
          },
          grantSnapshot: { automationGrantIds: [] },
          project: { spaceId: "space_1", ownerType: "personal", ownerUserId: "user_owner", companyId: null },
        },
      }) },
      agentProfile: { findFirst: vi.fn() },
      workerPool: { findFirst: vi.fn().mockResolvedValue({
        id: "a".repeat(32),
        status: "active",
        maxConcurrentRuns: 2,
        sessions: [{ requestedConcurrency: 2, lastSeenAt: new Date("2026-08-23T07:59:30.000Z"), linuxRuns: [] }],
      }) },
      agentWorker: { findMany: vi.fn() },
      deviceAgentRuntimeProfile: { findFirst: vi.fn() },
      projectDeviceWorkspace: { findFirst: vi.fn() },
      automationGrant: { findMany: vi.fn() },
    };

    await expect(loadPersistedLocalExecutionReadiness({
      loopRunId: "loop_run_1",
      nodeRunId: "node_run_1",
      now: new Date("2026-08-23T08:00:00.000Z"),
    }, db as never)).resolves.toMatchObject({
      readiness: {
        ready: false,
        reason: "profile_not_allowed",
        evidence: { agentProfileId: null, workerId: `linux-pool:${"a".repeat(32)}` },
      },
    });
    expect(db.agentProfile.findFirst).not.toHaveBeenCalled();
  });

  it("holds a Linux Worker assignment until its token-owned Pool has a fresh Session", async () => {
    const findPool = vi.fn().mockResolvedValue({
      id: "a".repeat(32), status: "active", maxConcurrentRuns: 2, sessions: [],
    });
    const db = {
      loopNodeRun: { findUnique: vi.fn().mockResolvedValue({
        id: "node_run_1", loopRunId: "loop_run_1", nodeKey: "code",
        loopRun: {
          projectId: "project_1",
          bindingSnapshot: {
            id: "binding_1", version: 3, createdByUserId: "user_owner",
            allowedAgentProfileIds: ["profile_codex"], allowedProviders: ["codex"],
            workerExecution: {
              workerPoolId: "a".repeat(32), workerRepositoryUrl: "https://github.com/humanthread/disaster.git",
              workerBranchPolicy: { allowedBranches: ["main"] },
              workerStageConfigurations: { code: { siteId: "b".repeat(32), model: "configured-model", reasoningEffort: "high" } },
            },
          },
          grantSnapshot: { automationGrantIds: [] }, project: { spaceId: "space_1", ownerType: "personal", ownerUserId: "user_owner", companyId: null },
        },
      }) },
      agentProfile: { findFirst: vi.fn().mockResolvedValue({ id: "profile_codex", provider: "codex", status: "active" }) },
      workerPool: { findFirst: findPool },
      agentWorker: { findMany: vi.fn() }, deviceAgentRuntimeProfile: { findFirst: vi.fn() },
      projectDeviceWorkspace: { findFirst: vi.fn() }, automationGrant: { findMany: vi.fn() },
    };

    await expect(loadPersistedLocalExecutionReadiness({
      loopRunId: "loop_run_1", nodeRunId: "node_run_1", now: new Date("2026-08-23T08:00:00.000Z"),
    }, db as never)).resolves.toMatchObject({ readiness: { ready: false, reason: "worker_offline" } });
    expect(findPool).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "a".repeat(32), ownerType: "personal", ownerUserId: "user_owner", companyId: null, status: "active", revokedAt: null },
    }));
  });

  it("uses the Project company Pool even when the Binding creator is a different member", async () => {
    const findPool = vi.fn().mockResolvedValue({
      id: "a".repeat(32), status: "active", maxConcurrentRuns: 2,
      sessions: [{ requestedConcurrency: 2, lastSeenAt: new Date("2026-08-23T07:59:30.000Z"), linuxRuns: [] }],
    });
    const db = {
      loopNodeRun: { findUnique: vi.fn().mockResolvedValue({
        id: "node_run_1", loopRunId: "loop_run_1", nodeKey: "code",
        loopRun: {
          projectId: "project_1",
          bindingSnapshot: {
            id: "binding_1", version: 3, createdByUserId: "user_member",
            allowedAgentProfileIds: ["profile_codex"], allowedProviders: ["codex"],
            workerExecution: {
              workerPoolId: "a".repeat(32), workerRepositoryUrl: "https://github.com/humanthread/disaster.git",
              workerBranchPolicy: { allowedBranches: ["main"] },
              workerStageConfigurations: { code: { siteId: "b".repeat(32), model: "configured-model", reasoningEffort: "high" } },
            },
          },
          grantSnapshot: { automationGrantIds: [] },
          project: { spaceId: "space_1", ownerType: "company", ownerUserId: null, companyId: "company_1" },
        },
      }) },
      agentProfile: { findFirst: vi.fn().mockResolvedValue({ id: "profile_codex", provider: "codex", status: "active" }) },
      workerPool: { findFirst: findPool },
      agentWorker: { findMany: vi.fn() }, deviceAgentRuntimeProfile: { findFirst: vi.fn() },
      projectDeviceWorkspace: { findFirst: vi.fn() }, automationGrant: { findMany: vi.fn() },
    };
    await expect(loadPersistedLocalExecutionReadiness({ loopRunId: "loop_run_1", nodeRunId: "node_run_1", now: new Date("2026-08-23T08:00:00.000Z") }, db as never)).resolves.toMatchObject({ readiness: { ready: true } });
    expect(findPool).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "a".repeat(32), ownerType: "company", ownerUserId: null, companyId: "company_1", status: "active", revokedAt: null },
    }));
  });

  it("selects the live Grant-authorized Worker when an older device sorts first", async () => {
    const db = {
      loopNodeRun: { findUnique: vi.fn().mockResolvedValue({
        id: "node_run_1",
        loopRunId: "loop_run_1",
        nodeKey: "code",
        loopRun: {
          projectId: "project_1",
          bindingSnapshot: {
            id: "binding_1",
            version: 3,
            createdByUserId: "user_owner",
            allowedAgentProfileIds: ["profile_codex"],
            allowedProviders: ["codex"],
          },
          grantSnapshot: { automationGrantIds: ["grant_new_device"] },
          project: { spaceId: "space_1" },
        },
      }) },
      agentProfile: { findFirst: vi.fn().mockResolvedValue({ id: "profile_codex", provider: "codex", status: "active" }) },
      agentWorker: { findMany: vi.fn().mockResolvedValue([
        {
          id: "local-worker:device-old",
          localDeviceId: "device-old",
          status: "online",
          version: 1,
          lastHeartbeatAt: new Date("2026-07-31T01:00:00.000Z"),
          capabilities: ["codex"],
          localDevice: { userId: "user_owner", status: "authorized" },
        },
        {
          id: "local-worker:device-new",
          localDeviceId: "device-new",
          status: "online",
          version: 1,
          lastHeartbeatAt: new Date("2026-07-31T01:59:59.000Z"),
          capabilities: ["workspace", "commands", "codex"],
          localDevice: { userId: "user_owner", status: "authorized" },
        },
      ]) },
      deviceAgentRuntimeProfile: { findFirst: vi.fn().mockImplementation(({ where }: { where: { localDeviceId: string } }) => (
        where.localDeviceId === "device-new"
          ? Promise.resolve({ id: "runtime-new", localDeviceId: "device-new", provider: "codex", status: "ready", version: 2 })
          : Promise.resolve({ id: "runtime-old", localDeviceId: "device-old", provider: "codex", status: "ready", version: 1 })
      )) },
      projectDeviceWorkspace: { findFirst: vi.fn().mockImplementation(({ where }: { where: { localDeviceId: string } }) => (
        where.localDeviceId === "device-new"
          ? Promise.resolve({ id: "workspace-new", projectId: "project_1", localDeviceId: "device-new", status: "ready", configurationVersion: 2 })
          : Promise.resolve({ id: "workspace-old", projectId: "project_1", localDeviceId: "device-old", status: "ready", configurationVersion: 1 })
      )) },
      automationGrant: { findMany: vi.fn().mockResolvedValue([{
        id: "grant_new_device",
        status: "active",
        version: 1,
        expiresAt: null,
        revokedAt: null,
        scope: {
          workspaceBindingIds: ["workspace-new"],
          agentProfileIds: ["profile_codex"],
          providers: ["codex"],
          deviceIds: ["device-new"],
          workerIds: ["local-worker:device-new"],
        },
      }]) },
    };

    await expect(loadPersistedLocalExecutionReadiness({
      loopRunId: "loop_run_1",
      nodeRunId: "node_run_1",
      now: new Date("2026-07-31T02:00:00.000Z"),
    }, db as never)).resolves.toMatchObject({
      readiness: {
        ready: true,
        reason: null,
        evidence: {
          workerId: "local-worker:device-new",
          deviceId: "device-new",
          runtimeProfileId: "runtime-new",
          workspaceBindingId: "workspace-new",
          automationGrantId: "grant_new_device",
        },
      },
    });
  });

  it("查询后审批延期或类型改变时CAS不使其过期", async () => {
    const now = new Date("2026-08-06T17:00:00.000Z");
    for (const changed of [{ type: "loop_runtime_safety", expiresAt: new Date(now.getTime() + 60_000) }, { type: "other", expiresAt: now }]) {
      const tx = {
        approvalRequest: { updateMany: vi.fn(async ({ where }: { where: { type?: string; expiresAt?: { lte: Date } } }) => ({
          count: (!where.type || where.type === changed.type) && (!where.expiresAt || changed.expiresAt <= where.expiresAt.lte) ? 1 : 0,
        })) },
        loopNodeRun: { updateMany: vi.fn() }, loopRun: { updateMany: vi.fn() },
      };
      const db = {
        approvalRequest: { findMany: vi.fn(async () => [{ id: "approval", loopRunId: "run", loopNodeRunId: "node" }]) },
        $transaction: vi.fn(async (callback: (value: typeof tx) => Promise<unknown>) => callback(tx)),
      };
      await expect(expirePendingRuntimeSafetyApprovals(now, db)).resolves.toEqual({ expired: 0 });
      expect(tx.loopNodeRun.updateMany).not.toHaveBeenCalled();
      expect(tx.loopRun.updateMany).not.toHaveBeenCalled();
    }
  });

  it("审批候选查询在事务外且每条短事务保留CAS幂等", async () => {
    const approvals = Array.from({ length: 3 }, (_, i) => ({ id: `approval_${i}`, loopRunId: "run", loopNodeRunId: "node" }));
    const tx = {
      approvalRequest: { updateMany: vi.fn().mockResolvedValueOnce({ count: 0 }).mockResolvedValue({ count: 1 }) },
      loopNodeRun: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      loopRun: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    };
    const findMany = vi.fn().mockResolvedValue(approvals);
    const transaction = vi.fn(async (callback: (value: typeof tx) => Promise<unknown>) => {
      expect(findMany).toHaveBeenCalledOnce();
      return callback(tx);
    });
    await expect(expirePendingRuntimeSafetyApprovals(new Date(), { approvalRequest: { findMany }, $transaction: transaction })).resolves.toEqual({ expired: 2 });
    expect(transaction).toHaveBeenCalledTimes(3);
    expect(tx.loopNodeRun.updateMany).toHaveBeenCalledTimes(2);
    expect(tx.loopRun.updateMany).toHaveBeenCalledTimes(2);
  });

  it("expires pending runtime safety approvals and fails their waiting Loop state", async () => {
    const tx = {
      approvalRequest: {
        findMany: vi.fn().mockResolvedValue([{
          id: "approval_1",
          loopRunId: "loop_run_1",
          loopNodeRunId: "node_run_1",
        }]),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      loopNodeRun: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      loopRun: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    };
    const db = { approvalRequest: { findMany: tx.approvalRequest.findMany }, $transaction: vi.fn(async (callback: (value: typeof tx) => Promise<unknown>) => callback(tx)) };
    const now = new Date("2026-08-06T17:00:00.000Z");

    await expect(expirePendingRuntimeSafetyApprovals(now, db)).resolves.toEqual({ expired: 1 });
    expect(tx.approvalRequest.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { type: "loop_runtime_safety", status: "pending", expiresAt: { lte: now } },
      take: 100,
      orderBy: [{ expiresAt: "asc" }, { id: "asc" }],
    }));
    expect(tx.approvalRequest.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "approval_1", status: "pending", type: "loop_runtime_safety", expiresAt: { lte: now } },
      data: expect.objectContaining({ status: "expired" }),
    }));
    expect(tx.loopNodeRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "node_run_1", loopRunId: "loop_run_1", status: "waiting_approval" },
      data: expect.objectContaining({ status: "failed" }),
    }));
    expect(tx.loopRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "loop_run_1", status: "waiting" },
      data: expect.objectContaining({ status: "failed", statusReason: "runtime_safety_expired" }),
    }));
  });
});

describe("matchReadyNodeRuntimeApproval", () => {
  it("matches only an approved, live, exact-action grant for the same NodeRun", () => {
    const now = new Date("2026-07-31T02:00:00.000Z");
    const approval = {
      id: "approval:assignment",
      loopRunId: "loop_run_1",
      loopNodeRunId: "node_run_1",
      type: "loop_runtime_safety",
      status: "approved",
      requestPayload: { actionFingerprint: "sha256:assignment" },
      grantPayload: {
        kind: "one_time_action",
        approvalId: "approval:assignment",
        actionFingerprint: "sha256:assignment",
        expiresAt: "2026-07-31T03:00:00.000Z",
        consumedAt: null,
      },
      expiresAt: new Date("2026-07-31T01:30:00.000Z"),
    };

    expect(matchReadyNodeRuntimeApproval({
      loopRunId: "loop_run_1",
      nodeRunId: "node_run_1",
      actionFingerprint: "sha256:assignment",
      approvals: [approval],
      now,
    })).toEqual({
      outcome: "auto_approve",
      reasonCode: "runtime_safety_approval_matched",
      matchedGrantId: "approval:assignment",
    });
    expect(matchReadyNodeRuntimeApproval({
      loopRunId: "loop_run_1",
      nodeRunId: "node_run_1",
      actionFingerprint: "sha256:other",
      approvals: [approval],
      now,
    })).toBeNull();
  });
});

describe("recoverExpiredRunAtomically", () => {
  it("writes the orphan transition and recovery signal in one transaction", async () => {
    const tx = {
      agentRun: {
        // A legacy local-Agent run has no Worker session, so nothing can prove
        // the process is alive and the orphan transition proceeds as before.
        findUnique: vi.fn().mockResolvedValue({ linuxWorkerPoolSessionId: null, workerProcessEpoch: null, status: "running" }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      agentWorker: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      workerPoolSession: { findUnique: vi.fn().mockResolvedValue(null) },
      outboxMessage: { upsert: vi.fn().mockResolvedValue({}) },
    };
    const db = {
      $transaction: vi.fn(async (callback: (value: typeof tx) => Promise<unknown>) => callback(tx)),
    };
    const now = new Date("2026-07-21T00:10:00.000Z");

    await expect(recoverExpiredRunAtomically({
      id: "agent_run_1",
      loopRunId: "loop_run_1",
      leaseGeneration: 3,
      workerId: "worker_1",
      now,
    }, db)).resolves.toBe(true);

    expect(db.$transaction).toHaveBeenCalledOnce();
    expect(tx.agentRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: "agent_run_1",
        leaseGeneration: 3,
        leaseExpiresAt: { lte: now },
        status: { in: ["claimed", "starting", "running", "waiting_approval", "waiting_tui_interaction"] },
      }),
      data: expect.objectContaining({ status: "orphaned", finishedAt: now }),
    }));
    expect(tx.outboxMessage.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({
        topic: "run.recover",
        aggregateId: "loop_run_1",
        payload: {
          loopRunId: "loop_run_1",
          runId: "agent_run_1",
          reason: "orphaned",
        },
      }),
    }));
    expect(tx.agentWorker.updateMany).toHaveBeenCalledWith({
      where: { id: "worker_1", activeRunCount: { gt: 0 } },
      data: { activeRunCount: { decrement: 1 } },
    });
  });

  /**
   * An expired lease only proves the platform stopped hearing from the Worker.
   * When the Worker session is still alive and carries the same process
   * generation that claimed the run, the Attempt is alive: orphaning it would
   * strand a waiting human interaction forever.
   */
  function recoveryTx(input: {
    run?: { linuxWorkerPoolSessionId: string | null; workerProcessEpoch: string | null };
    session?: { id: string; processEpoch: string | null; status: string; revokedAt: Date | null; expiresAt: Date } | null;
    /** Terminal lifecycle events the Worker already reported for this Attempt. */
    terminalEvents?: Array<{ occurredAt: Date; payload: Record<string, unknown> }>;
  } = {}) {
    return {
      agentRun: {
        findUnique: vi.fn().mockResolvedValue({
          linuxWorkerPoolSessionId: input.run?.linuxWorkerPoolSessionId ?? "c".repeat(32),
          workerProcessEpoch: input.run?.workerProcessEpoch === undefined ? "9".repeat(32) : input.run.workerProcessEpoch,
          status: "waiting_tui_interaction",
          loopNodeRunId: "node_run_1",
          loopNodeAttempt: { id: "attempt_1" },
        }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      orchestrationEvent: {
        findMany: vi.fn().mockResolvedValue(input.terminalEvents ?? []),
      },
      agentWorker: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      workerPoolSession: {
        findUnique: vi.fn().mockResolvedValue(input.session === undefined ? {
          id: "c".repeat(32),
          processEpoch: "9".repeat(32),
          status: "active",
          revokedAt: null,
          expiresAt: new Date("2026-07-21T00:20:00.000Z"),
        } : input.session),
      },
      outboxMessage: { upsert: vi.fn().mockResolvedValue({}) },
    };
  }

  it("keeps an expired run alive while its worker session is still active", async () => {
    const tx = recoveryTx();
    const db = { $transaction: vi.fn(async (callback: (value: typeof tx) => Promise<unknown>) => callback(tx)) };

    await expect(recoverExpiredRunAtomically({
      id: "agent_run_1",
      loopRunId: "loop_run_1",
      leaseGeneration: 3,
      workerId: null,
      now: new Date("2026-07-21T00:10:00.000Z"),
    }, db)).resolves.toBe(false);

    expect(tx.agentRun.updateMany).not.toHaveBeenCalled();
    expect(tx.outboxMessage.upsert).not.toHaveBeenCalled();
  });

  it("orphans an attempt the live worker already gave up on", async () => {
    // 进程还活着、会话还在续期，但它早已为这个 Attempt 发出 stage.failed 并结束
    // 本地执行，只是结果没有落到平台：只靠「进程存活」判定会让这条 Run 永久占用
    // 租约，人再也等不到重跑。
    const now = new Date("2026-07-21T00:10:00.000Z");
    const tx = recoveryTx({
      terminalEvents: [{
        occurredAt: new Date(now.getTime() - 5 * 60_000),
        payload: { attemptId: "attempt_1", attemptNo: 1 },
      }],
    });
    const db = { $transaction: vi.fn(async (callback: (value: typeof tx) => Promise<unknown>) => callback(tx)) };

    await expect(recoverExpiredRunAtomically({
      id: "agent_run_1",
      loopRunId: "loop_run_1",
      leaseGeneration: 3,
      workerId: null,
      now,
    }, db)).resolves.toBe(true);

    expect(tx.agentRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "orphaned", exitReason: "worker_attempt_abandoned" }),
    }));
    expect(tx.outboxMessage.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({ topic: "run.recover", aggregateId: "loop_run_1" }),
    }));
  });

  it("keeps an attempt that finished locally moments ago while its result may be in flight", async () => {
    const now = new Date("2026-07-21T00:10:00.000Z");
    const tx = recoveryTx({
      terminalEvents: [{
        occurredAt: new Date(now.getTime() - 5_000),
        payload: { attemptId: "attempt_1" },
      }],
    });
    const db = { $transaction: vi.fn(async (callback: (value: typeof tx) => Promise<unknown>) => callback(tx)) };

    await expect(recoverExpiredRunAtomically({
      id: "agent_run_1",
      loopRunId: "loop_run_1",
      leaseGeneration: 3,
      workerId: null,
      now,
    }, db)).resolves.toBe(false);

    expect(tx.agentRun.updateMany).not.toHaveBeenCalled();
  });

  it("ignores terminal events that belong to another attempt", async () => {
    const now = new Date("2026-07-21T00:10:00.000Z");
    const tx = recoveryTx({
      terminalEvents: [{
        occurredAt: new Date(now.getTime() - 5 * 60_000),
        payload: { attemptId: "attempt_other" },
      }],
    });
    const db = { $transaction: vi.fn(async (callback: (value: typeof tx) => Promise<unknown>) => callback(tx)) };

    await expect(recoverExpiredRunAtomically({
      id: "agent_run_1",
      loopRunId: "loop_run_1",
      leaseGeneration: 3,
      workerId: null,
      now,
    }, db)).resolves.toBe(false);
  });

  it("orphans an expired run once the worker process generation was replaced", async () => {
    const tx = recoveryTx({ session: { id: "c".repeat(32), processEpoch: "8".repeat(32), status: "active", revokedAt: null, expiresAt: new Date("2026-07-21T00:20:00.000Z") } });
    const db = { $transaction: vi.fn(async (callback: (value: typeof tx) => Promise<unknown>) => callback(tx)) };

    await expect(recoverExpiredRunAtomically({
      id: "agent_run_1",
      loopRunId: "loop_run_1",
      leaseGeneration: 3,
      workerId: null,
      now: new Date("2026-07-21T00:10:00.000Z"),
    }, db)).resolves.toBe(true);

    expect(tx.agentRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "orphaned", exitReason: "lease_expired" }),
    }));
  });

  it("does not release Worker capacity when the expired lease loses the CAS", async () => {
    const tx = {
      agentRun: {
        findUnique: vi.fn().mockResolvedValue({ linuxWorkerPoolSessionId: null, workerProcessEpoch: null, status: "running" }),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      agentWorker: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      workerPoolSession: { findUnique: vi.fn().mockResolvedValue(null) },
      outboxMessage: { upsert: vi.fn().mockResolvedValue({}) },
    };
    const db = {
      $transaction: vi.fn(async (callback: (value: typeof tx) => Promise<unknown>) => callback(tx)),
    };

    await expect(recoverExpiredRunAtomically({
      id: "agent_run_1",
      loopRunId: "loop_run_1",
      leaseGeneration: 3,
      workerId: "worker_1",
      now: new Date("2026-07-21T00:10:00.000Z"),
    }, db)).resolves.toBe(false);

    expect(tx.agentWorker.updateMany).not.toHaveBeenCalled();
    expect(tx.outboxMessage.upsert).not.toHaveBeenCalled();
  });
});

describe("resolveProductionOutboxTopics", () => {
  it("always claims durable Loop notification projection signals", () => {
    expect(resolveProductionOutboxTopics({ loop: false, graphV1: false }))
      .toContain("loop.notification.intent");
    expect(resolveProductionOutboxTopics({ loop: false, graphV1: false }))
      .toContain("repository.verification.requested");
  });

  it("claims platform execution only when both Loop rollout flags are enabled", () => {
    expect(resolveProductionOutboxTopics({ loop: false, graphV1: true })).not.toContain("loop.platform.execute");
    expect(resolveProductionOutboxTopics({ loop: true, graphV1: false })).not.toContain("loop.platform.execute");
    expect(resolveProductionOutboxTopics({ loop: true, graphV1: true })).toContain("loop.platform.execute");
  });
});

describe("loadWaitingLoopCandidates", () => {
  it("loads timers and plugin waits without treating callback waits as recoverable work", async () => {
    const findMany = vi.fn().mockResolvedValue([{
      id: "attempt_1",
      attempt: 2,
      version: 4,
      checkpoint: { waitingReason: "timer", wakeAt: "2026-07-30T07:00:00.000Z" },
      loopNodeRun: {
        id: "node_run_1",
        loopRunId: "loop_run_1",
        version: 6,
        inputSnapshot: { objective: "Ship" },
      },
    }]);

    const now = new Date("2026-07-30T07:00:00.000Z");
    await expect(loadWaitingLoopCandidates(100, now, {
      loopNodeAttempt: { findMany },
    } as never)).resolves.toEqual([{
      loopRunId: "loop_run_1",
      nodeRunId: "node_run_1",
      nodeRunVersion: 6,
      attemptId: "attempt_1",
      attemptNo: 2,
      attemptVersion: 4,
      inputSnapshot: { objective: "Ship" },
      checkpoint: { waitingReason: "timer", wakeAt: "2026-07-30T07:00:00.000Z" },
    }]);

    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        executorType: { in: ["platform", "local"] },
        status: "waiting",
        OR: [
          { checkpoint: { path: "$.waitingReason", equals: "timer" } },
          { checkpoint: { path: "$.waitingReason", equals: "plugin_wait" } },
        ],
        AND: [{ checkpoint: { path: "$.wakeAt", lte: now.toISOString() } }],
        loopNodeRun: expect.objectContaining({
          status: "waiting_input",
          loopRun: expect.objectContaining({
            engineKind: "graph_v1",
            status: "waiting",
          }),
        }),
      }),
      take: 100,
    }));
  });
});

const gatewayTargetSnapshot = {
  target: {
    type: "execution_gateway" as const,
    companyId: "company_1",
    haGroupId: "a".repeat(32),
    installationId: "installation-a",
  },
  resolvedAt: "2026-11-04T04:00:00.000Z",
};

const gatewayBindingSnapshot = {
  id: "binding_1",
  version: 3,
  createdByUserId: "user_owner",
  allowedAgentProfileIds: ["profile_1"],
  allowedProviders: ["codex"],
};

const gatewayExecutionNode = {
  key: "work",
  nodeId: "work_v2",
  label: "Work",
  type: "agent_action" as const,
  executionTarget: "local" as const,
  promptTemplate: "Work",
  offlinePolicy: "local_capable" as const,
};

function gatewayReadinessDb(overrides: Record<string, unknown> = {}) {
  const run = {
    projectId: "project_1",
    bindingSnapshot: gatewayBindingSnapshot,
    executionSnapshot: gatewayTargetSnapshot,
    grantSnapshot: { automationGrantIds: [] },
    loopVersionId: "loop_version_1",
    runGraphSnapshot: null,
    loopVersion: { id: "loop_version_1", graph: readyGraphV2 },
    project: { spaceId: "space_1", ownerType: "company", ownerUserId: null, companyId: "company_1" },
  };
  const db = {
    $transaction: vi.fn(async (callback: (value: unknown) => Promise<unknown>) => callback(db)),
    loopNodeRun: {
      findUnique: vi.fn().mockResolvedValue({
        id: "node_run_1",
        loopRunId: "loop_run_1",
        nodeKey: "work",
        loopRun: run,
      }),
      findMany: vi.fn().mockResolvedValue([{
        id: "node_run_1",
        loopRunId: "loop_run_1",
        nodeKey: "work",
        activationNo: 1,
        attemptCount: 0,
        inputSnapshot: { objective: "Ship" },
        version: 1,
        loopRun: {
          ...run,
          bindingId: "binding_1",
          version: 4,
          policySnapshot: {},
        },
      }]),
    },
    project: {
      findUnique: vi.fn().mockResolvedValue({
        id: "project_1",
        companyId: "company_1",
        ownerType: "company",
        ownerUserId: null,
      }),
    },
    gatewayHaGroup: {
      findUnique: vi.fn().mockResolvedValue({
        id: "a".repeat(32),
        companyDigest: gatewayCompanyDigest("company_1"),
        archivedAt: null,
      }),
    },
    gatewayNode: {
      findFirst: vi.fn().mockResolvedValue({ id: "b".repeat(32) }),
    },
    gatewayProjectBinding: {
      findMany: vi.fn().mockResolvedValue([{
        id: "gateway_binding_1",
        projectDigest: gatewayProjectDigest("project_1"),
        haGroupId: "a".repeat(32),
        status: "active",
      }]),
    },
    ...overrides,
  };
  return db;
}

describe("gateway execution readiness", () => {
  it("reads gateway readiness from persisted HA leadership without touching local Worker tables", async () => {
    const db = gatewayReadinessDb();
    const now = new Date("2026-11-04T04:00:00.000Z");

    const persisted = await loadPersistedLocalExecutionReadiness({
      loopRunId: "loop_run_1",
      nodeRunId: "node_run_1",
      now,
    }, db as never);

    expect(persisted.recipientUserId).toBe("user_owner");
    expect(persisted.readiness).toMatchObject({
      ready: true,
      reason: null,
      evidence: {
        bindingId: "binding_1",
        bindingVersion: 3,
        agentProfileId: "profile_1",
        workerId: `gateway:${"b".repeat(32)}`,
      },
    });
    expect(persisted.readiness.configurationVersion).toMatch(/^configuration:[a-f0-9]{64}$/u);
    expect(db.gatewayNode.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        role: "leader",
        status: "online",
        lastSeenAt: { gt: new Date(now.getTime() - 90_000) },
      }),
    }));
  });

  it("marks a Ready node as a gateway candidate instead of a local Agent lease", async () => {
    const db = gatewayReadinessDb();
    const candidates = await loadReadyLoopNodes(
      10,
      new Date("2026-11-04T04:00:00.000Z"),
      db as never,
    );

    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({
      nodeKey: "work",
      executionGateway: true,
      localExecutionReadiness: { ready: true, reason: null },
    });
  });
});

describe("dispatchProductionReadyNode gateway execution", () => {
  const now = new Date("2026-11-04T04:00:00.000Z");
  const gatewayCandidate = {
    ...readyCandidate,
    nodeKey: "work",
    node: gatewayExecutionNode,
    executionGateway: true as const,
    agentProfileId: undefined,
  };
  const gatewayAssignment = {
    ...assignment,
    nodeKey: "work",
    executionTarget: "local" as const,
    occurredAt: now,
  };

  it("activates through the persisted gateway path instead of the local Worker lease", async () => {
    const dependencies = {
      ...dispatchDependencies(),
      activateGatewayExecutionTarget: vi.fn().mockResolvedValue({
        status: "activated",
        nodeRunId: "node_run_1",
        attemptId: "loop_attempt:1",
        agentRunId: "agent_run:gateway",
        attemptNo: 1,
        leaseGeneration: 0,
      }),
    };

    await dispatchProductionReadyNode(gatewayCandidate, gatewayAssignment, dependencies);

    expect(dependencies.activateGatewayExecutionTarget).toHaveBeenCalledWith({
      loopRunId: "loop_run_1",
      projectId: "project_1",
      nodeRunId: "node_run_1",
      nodeRunVersion: 1,
      nodeKey: "work",
      activationNo: 1,
      attemptCount: 0,
      inputSnapshot: { objective: "Ship" },
      occurredAt: now,
      correlationId: "loop:loop_run_1",
      actor: { type: "system", id: "loop-scheduler" },
    });
    expect(dependencies.activate).not.toHaveBeenCalled();
    expect(dependencies.db.$transaction).not.toHaveBeenCalled();
  });

  it("parks the node on worker_offline without creating an attempt or lease", async () => {
    const waitForConfiguration = vi.fn().mockResolvedValue({
      status: "waiting_configuration",
      nodeRunVersion: 2,
    });
    const dependencies = {
      ...dispatchDependencies(),
      waitForConfiguration,
      activateGatewayExecutionTarget: vi.fn().mockResolvedValue({
        status: "waiting_configuration",
        reason: "worker_offline",
        configurationVersion: `configuration:${"c".repeat(64)}`,
        recipientUserId: "user_owner",
        evidence: {
          bindingId: "binding_1",
          bindingVersion: 3,
          agentProfileId: "profile_1",
          provider: null,
          workerId: null,
          workerVersion: null,
          deviceId: null,
          runtimeProfileId: null,
          runtimeVersion: null,
          workspaceBindingId: null,
          workspaceConfigurationVersion: null,
          automationGrantId: null,
          automationGrantVersion: null,
        },
      }),
    };

    await dispatchProductionReadyNode(gatewayCandidate, gatewayAssignment, dependencies);

    expect(waitForConfiguration).toHaveBeenCalledWith(expect.objectContaining({
      loopRunId: "loop_run_1",
      nodeRunId: "node_run_1",
      nodeRunVersion: 1,
      projectId: "project_1",
      recipientUserId: "user_owner",
      waitingReason: "worker_offline",
      configurationVersion: `configuration:${"c".repeat(64)}`,
      evidence: expect.objectContaining({ bindingId: "binding_1" }),
    }));
    expect(dependencies.activate).not.toHaveBeenCalled();
    expect(dependencies.activateGatewayExecutionTarget).toHaveBeenCalledOnce();
  });
});
