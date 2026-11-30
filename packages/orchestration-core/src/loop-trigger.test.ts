import { describe, expect, it } from "vitest";
import {
  bindingMatchesMilestoneEvent,
  buildLoopTriggerIdentity,
  bindingMatchesTaskEvent,
  resolveLoopExecutionSnapshot,
  resolveLoopTriggerSnapshots,
} from "./loop-trigger";

const resourcePolicy = {
  schemaVersion: 1,
  allowedWorkerPoolIds: ["a".repeat(32)],
  allowedPackageVersions: [],
  limits: {
    maxConcurrency: 1,
    maxCpu: 8,
    maxMemoryMb: 16_384,
    maxGpu: 0,
    maxDurationMs: 3_600_000,
    maxCostUsd: 10,
  },
  network: { mode: "none", targets: [] },
  dataBoundaries: {
    allowedAssetKinds: ["text"],
    desktopCrossProjectRead: false,
    allowedSecretScopes: ["project"],
  },
  approval: { requiredForNewPermissions: true, requiredForProduction: true },
} as const;

const binding = {
  id: "binding_1",
  projectId: "project_1",
  loopDefinitionId: "loop_definition_1",
  activeVersionId: "loop_version_1",
  status: "enabled",
  version: 2,
  createdByUserId: "user_owner",
  triggerPolicy: { manual: true, taskEvents: ["task.completed"] },
  parameterOverrides: { limits: { maxStages: 3, maxRepeatCount: 2, maxTransitions: 8 } },
  notificationPolicy: { onFailure: true },
  automationGrantIds: ["grant_1"],
  allowedAgentProfileIds: ["profile_codex"],
  allowedProviders: ["codex"],
  activeVersion: {
    id: "loop_version_1",
    status: "published",
    maxStages: 4,
    maxRepeatCount: 3,
    platformMaxTransitions: 12,
  },
};

const latestVersion = {
  id: "loop_version_2",
  status: "published",
  maxStages: 6,
  maxRepeatCount: 4,
  platformMaxTransitions: 20,
};

describe("Loop trigger contracts", () => {
  it("derives bounded stable run and receipt identities", () => {
    const first = buildLoopTriggerIdentity({
      bindingId: "binding_1",
      triggerType: "manual",
      sourceEventId: "command_1",
    });
    expect(buildLoopTriggerIdentity({
      bindingId: "binding_1",
      triggerType: "manual",
      sourceEventId: "command_1",
    })).toEqual(first);
    expect(first.runId.length).toBeLessThanOrEqual(96);
    expect(first.triggerReceiptId.length).toBeLessThanOrEqual(128);
  });

  it("keeps trigger identities distinct when IDs contain delimiter characters", () => {
    const first = buildLoopTriggerIdentity({
      bindingId: "a",
      triggerType: "manual",
      sourceEventId: "b\0manual\0c",
    });
    const second = buildLoopTriggerIdentity({
      bindingId: "a\0manual\0b",
      triggerType: "manual",
      sourceEventId: "c",
    });

    expect(first).not.toEqual(second);
  });

  it("builds stable identities for scheduled and catch-up triggers", () => {
    expect(buildLoopTriggerIdentity({
      bindingId: "binding_1", triggerType: "scheduled", sourceEventId: "a".repeat(32),
    })).toEqual(buildLoopTriggerIdentity({
      bindingId: "binding_1", triggerType: "scheduled", sourceEventId: "a".repeat(32),
    }));
    expect(buildLoopTriggerIdentity({
      bindingId: "binding_1", triggerType: "catch_up", sourceEventId: "a".repeat(32),
    }).runId).not.toBe(buildLoopTriggerIdentity({
      bindingId: "binding_1", triggerType: "scheduled", sourceEventId: "a".repeat(32),
    }).runId);
  });

  it("lowers published budgets through validated binding overrides", () => {
    expect(resolveLoopTriggerSnapshots(binding)).toMatchObject({
      budgetSnapshot: { maxStages: 3, maxRepeatCount: 2, maxTransitions: 8 },
      grantSnapshot: { automationGrantIds: ["grant_1"] },
      bindingSnapshot: {
        allowedAgentProfileIds: ["profile_codex"],
        allowedProviders: ["codex"],
        createdByUserId: "user_owner",
      },
      policySnapshot: {
        triggerPolicy: { manual: true, taskEvents: ["task.completed"] },
        notificationPolicy: { onFailure: true },
      },
    });
  });

  it("follows the latest published version by default", () => {
    expect(resolveLoopTriggerSnapshots({
      ...binding,
      parameterOverrides: {},
      loopDefinition: { scope: "project", latestPublishedVersion: latestVersion },
    })).toMatchObject({
      bindingSnapshot: {
        activeVersionId: "loop_version_2",
        versionPolicy: "latest",
      },
      budgetSnapshot: {
        maxStages: 6,
        maxRepeatCount: 4,
        maxTransitions: 20,
      },
    });
  });

  it("uses the Definition active version even when a legacy Binding is pinned", () => {
    expect(resolveLoopTriggerSnapshots({
      ...binding,
      parameterOverrides: { versionPolicy: "pinned" },
      loopDefinition: { scope: "project", latestPublishedVersion: latestVersion },
    })).toMatchObject({
      bindingSnapshot: {
        activeVersionId: "loop_version_2",
        versionPolicy: "latest",
      },
      budgetSnapshot: {
        maxStages: 6,
        maxRepeatCount: 4,
        maxTransitions: 20,
      },
    });
  });

  it("rejects an unknown version policy", () => {
    expect(() => resolveLoopTriggerSnapshots({
      ...binding,
      parameterOverrides: { versionPolicy: "v3" },
    })).toThrowError(expect.objectContaining({ code: "validation_failed" }));
  });

  it("composes Project Worker resources with Binding stage policy into the immutable snapshot", () => {
    const snapshots = resolveLoopTriggerSnapshots({
      ...binding,
      project: {
        workerPoolId: "a".repeat(32),
        resourcePolicy,
        workerRepositoryUrl: "https://github.com/humanthread/disaster.git",
        workerBranchPolicy: { allowedBranches: ["main"] },
      },
      workerStageConfigurations: {
        work: { siteId: "b".repeat(32), model: "configured-model", reasoningEffort: "high" },
      },
    });

    expect(snapshots.bindingSnapshot).toMatchObject({
      workerExecution: {
        workerPoolId: "a".repeat(32),
        workerRepositoryUrl: "https://github.com/humanthread/disaster.git",
        workerBranchPolicy: { allowedBranches: ["main"] },
        resourcePolicy,
        workerStageConfigurations: {
          work: { siteId: "b".repeat(32), model: "configured-model", reasoningEffort: "high" },
        },
      },
    });
  });

  it("treats an empty persisted Worker Pool allowlist as unusable", () => {
    expect(() => resolveLoopTriggerSnapshots({
      ...binding,
      project: {
        workerPoolId: null,
        resourcePolicy: { ...resourcePolicy, allowedWorkerPoolIds: [] },
        workerRepositoryUrl: "https://github.com/humanthread/disaster.git",
        workerBranchPolicy: { allowedBranches: ["main"] },
      },
      workerStageConfigurations: {
        work: { siteId: "b".repeat(32), model: "configured-model", reasoningEffort: "high" },
      },
    })).toThrowError(expect.objectContaining({
      code: "validation_failed",
      reason: "worker_pool_not_allowed",
    }));
  });

  it("rejects unknown ResourcePolicy fields instead of silently accepting them", () => {
    expect(() => resolveLoopTriggerSnapshots({
      ...binding,
      project: {
        workerPoolId: "a".repeat(32),
        resourcePolicy: { ...resourcePolicy, unrestrictedPools: true },
        workerRepositoryUrl: "https://github.com/humanthread/disaster.git",
        workerBranchPolicy: { allowedBranches: ["main"] },
      },
      workerStageConfigurations: {
        work: { siteId: "b".repeat(32), model: "configured-model", reasoningEffort: "high" },
      },
    })).toThrowError(expect.objectContaining({
      code: "validation_failed",
      reason: "resource_policy_invalid",
    }));
  });

  it("freezes the normalized ResourcePolicy instead of retaining caller mutations", () => {
    const projectPolicy = {
      ...resourcePolicy,
      allowedWorkerPoolIds: ["b".repeat(32), "a".repeat(32), "a".repeat(32)],
    };
    const snapshots = resolveLoopTriggerSnapshots({
      ...binding,
      project: {
        workerPoolId: "a".repeat(32),
        resourcePolicy: projectPolicy,
        workerRepositoryUrl: "https://github.com/humanthread/disaster.git",
        workerBranchPolicy: { allowedBranches: ["main"] },
      },
      workerStageConfigurations: {
        work: { siteId: "b".repeat(32), model: "configured-model", reasoningEffort: "high" },
      },
    });

    expect(snapshots.bindingSnapshot.workerExecution?.resourcePolicy.allowedWorkerPoolIds)
      .toEqual(["a".repeat(32), "b".repeat(32)]);
    projectPolicy.allowedWorkerPoolIds.push("c".repeat(32));
    expect(snapshots.bindingSnapshot.workerExecution?.resourcePolicy.allowedWorkerPoolIds)
      .toEqual(["a".repeat(32), "b".repeat(32)]);
  });

  it("pins a selected Linux Worker Pool instead of inferring Local Agent execution", () => {
    const snapshots = resolveLoopTriggerSnapshots({
      ...binding,
      project: {
        workerPoolId: "a".repeat(32),
        resourcePolicy,
        workerRepositoryUrl: "https://github.com/humanthread/disaster.git",
        workerBranchPolicy: { allowedBranches: ["*-HT-*"] },
      },
      workerStageConfigurations: {
        work: { siteId: "b".repeat(32), model: "configured-model", reasoningEffort: "high" },
      },
    });

    expect(resolveLoopExecutionSnapshot({
      target: { type: "linux_worker_pool", workerPoolId: "a".repeat(32), poolDisplayName: "ht-agent" },
      bindingSnapshot: snapshots.bindingSnapshot,
      resolvedAt: new Date("2026-08-29T10:00:00.000Z"),
    })).toEqual({
      target: { type: "linux_worker_pool", workerPoolId: "a".repeat(32), poolDisplayName: "ht-agent" },
      workerExecution: snapshots.bindingSnapshot.workerExecution,
      resolvedAt: "2026-08-29T10:00:00.000Z",
      resourcePolicyVersion: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
    });
  });

  it("rejects a Linux Worker selection when the Binding has no complete Worker configuration", () => {
    const snapshots = resolveLoopTriggerSnapshots(binding);

    expect(() => resolveLoopExecutionSnapshot({
      target: { type: "linux_worker_pool", workerPoolId: "a".repeat(32), poolDisplayName: "ht-agent" },
      bindingSnapshot: snapshots.bindingSnapshot,
      resolvedAt: new Date("2026-08-29T10:00:00.000Z"),
    })).toThrowError(expect.objectContaining({ code: "validation_failed" }));
  });

  it("keeps an explicit Local Agent target local when the Binding also has a Worker configuration", () => {
    const snapshots = resolveLoopTriggerSnapshots({
      ...binding,
      project: {
        workerPoolId: "a".repeat(32),
        workerRepositoryUrl: "https://github.com/humanthread/disaster.git",
        workerBranchPolicy: { allowedBranches: ["*-HT-*"] },
      },
      workerStageConfigurations: {
        work: { siteId: "b".repeat(32), model: "configured-model", reasoningEffort: "high" },
      },
    });

    expect(resolveLoopExecutionSnapshot({
      target: {
        type: "local_agent",
        agentProfileId: "profile_codex",
        profileDisplayName: "Gelsang Codex",
        provider: "codex",
      },
      bindingSnapshot: snapshots.bindingSnapshot,
      resolvedAt: new Date("2026-08-29T10:00:00.000Z"),
    })).toEqual({
      target: {
        type: "local_agent",
        agentProfileId: "profile_codex",
        profileDisplayName: "Gelsang Codex",
        provider: "codex",
      },
      resolvedAt: "2026-08-29T10:00:00.000Z",
    });
  });

  it("accepts a DeepSeek Local Agent in Loop snapshots and execution", () => {
    const snapshots = resolveLoopTriggerSnapshots({
      ...binding,
      allowedAgentProfileIds: ["profile_deepseek"],
      allowedProviders: ["deepseek"],
    });

    expect(resolveLoopExecutionSnapshot({
      target: {
        type: "local_agent",
        agentProfileId: "profile_deepseek",
        profileDisplayName: "DeepSeek",
        provider: "deepseek",
      },
      bindingSnapshot: snapshots.bindingSnapshot,
      resolvedAt: new Date("2026-08-29T10:00:00.000Z"),
    }).target).toEqual({
      type: "local_agent",
      agentProfileId: "profile_deepseek",
      profileDisplayName: "DeepSeek",
      provider: "deepseek",
    });
  });

  it("marks a complete legacy Binding resource as a legacy ResourcePolicy", () => {
    const snapshots = resolveLoopTriggerSnapshots({
      ...binding,
      project: { workerPoolId: null, workerRepositoryUrl: null, workerBranchPolicy: null },
      workerPoolId: "a".repeat(32),
      workerRepositoryUrl: "https://github.com/humanthread/disaster.git",
      workerBranchPolicy: { allowedBranches: ["main"] },
      workerStageConfigurations: {
        work: { siteId: "b".repeat(32), model: "configured-model", reasoningEffort: "high" },
      },
    });
    expect(snapshots.bindingSnapshot.workerExecution).toMatchObject({
      workerPoolId: "a".repeat(32),
      resourcePolicySource: "legacy_v1",
      resourcePolicy: { allowedWorkerPoolIds: ["a".repeat(32)] },
    });
  });

  it("rejects persisted overrides that raise a published budget", () => {
    expect(() => resolveLoopTriggerSnapshots({
      ...binding,
      parameterOverrides: { limits: { maxTransitions: 13 } },
    })).toThrowError(expect.objectContaining({ code: "validation_failed" }));
  });

  it("matches only enabled Task event declarations", () => {
    expect(bindingMatchesTaskEvent(binding, "task.completed")).toBe(true);
    expect(bindingMatchesTaskEvent(binding, "task.started")).toBe(false);
    expect(bindingMatchesTaskEvent({ ...binding, status: "disabled" }, "task.completed")).toBe(false);
  });

  it("matches enabled milestone release events and keeps their identities distinct", () => {
    const releaseBinding = {
      ...binding,
      triggerPolicy: {
        manual: true,
        taskEvents: [],
        milestoneEvents: ["milestone.release_ready"],
      },
    };
    expect(bindingMatchesMilestoneEvent(releaseBinding, "milestone.release_ready")).toBe(true);
    expect(bindingMatchesMilestoneEvent(releaseBinding, "milestone.other")).toBe(false);
    expect(buildLoopTriggerIdentity({
      bindingId: "binding_1",
      triggerType: "milestone_event",
      sourceEventId: "event_release_ready",
    })).not.toEqual(buildLoopTriggerIdentity({
      bindingId: "binding_1",
      triggerType: "task_event",
      sourceEventId: "event_release_ready",
    }));
  });
});
