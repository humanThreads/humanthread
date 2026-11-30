import { describe, expect, it } from "vitest";

import {
  LOOP_CONFIGURATION_WAIT_DTO_SCHEMA_VERSION,
  buildLoopConfigurationWaitDto,
  buildProjectResourcePolicySummary,
  buildWorkerPoolResourceSummary,
  projectResourcePolicyDigest,
  resolveProjectResourceDecision,
  type ProjectResourceDecisionInput,
  type ProjectResourcePolicy,
} from "./project-resource-policy";

const poolId = "a".repeat(32);
const otherPoolId = "b".repeat(32);
const digest = `sha256:${"c".repeat(64)}`;

const policy = {
  schemaVersion: 1,
  allowedWorkerPoolIds: [poolId],
  allowedPackageVersions: [],
  limits: {
    maxConcurrency: 2,
    maxCpu: 8,
    maxMemoryMb: 16_384,
    maxGpu: 1,
    maxDiskMb: 102_400,
    maxDurationMs: 3_600_000,
    maxCostUsd: 10,
  },
  network: { mode: "none", targets: [] },
  dataBoundaries: {
    allowedAssetKinds: ["text", "image"],
    desktopCrossProjectRead: false,
    allowedSecretScopes: ["project"],
  },
  approval: {
    requiredForNewPermissions: true,
    requiredForProduction: true,
  },
} satisfies ProjectResourcePolicy;

function decisionInput(overrides: Partial<ProjectResourceDecisionInput> = {}): ProjectResourceDecisionInput {
  return {
    workerPoolId: poolId,
    workerCompanyId: "company_1",
    projectCompanyId: "company_1",
    worker: {
      cpu: 4,
      memoryMb: 8_192,
      gpu: 0,
      diskMb: 51_200,
      status: "active",
      health: "idle",
      processEpoch: "1".repeat(32),
      concurrency: 1,
      assetKinds: ["text"],
      secretScopes: ["project"],
      networkTargets: [],
      packages: [],
    },
    required: {
      concurrency: 1,
      cpu: 2,
      memoryMb: 4_096,
      gpu: 0,
      diskMb: 25_600,
      durationMs: 300_000,
      costUsd: 2,
      assetKinds: ["text"],
      secretScopes: ["project"],
      networkTargets: [],
      packages: [],
    },
    ...overrides,
  };
}

describe("Project ResourcePolicy", () => {
  it("builds a stable, non-sensitive wait DTO for each authorization failure", () => {
    const wait = buildLoopConfigurationWaitDto({
      waitingReason: "worker_pool_not_allowed",
      configurationVersion: "policy:sha256:resource",
      projectId: "project_1",
    });

    expect(wait).toEqual({
      schemaVersion: LOOP_CONFIGURATION_WAIT_DTO_SCHEMA_VERSION,
      code: "worker_pool_not_allowed",
      waitingReason: "worker_pool_not_allowed",
      repairAction: "通过公司执行网关配置健康且启用的执行资源",
      configurationVersion: "policy:sha256:resource",
      repairRoute: "/projects/project_1/settings?tab=overview",
    });
    expect(JSON.stringify(wait)).not.toMatch(/token|password|dsn|database_url|environment/iu);
  });

  it("turns malformed persisted wait evidence into a stable invalid-policy repair", () => {
    const wait = buildLoopConfigurationWaitDto({
      waitingReason: "resource_limit_exceeded",
      configurationVersion: "policy:sha256:stale",
      readinessEvidence: {
        configurationVersion: "policy:sha256:resource",
        credentials: { token: "must-not-leak" },
        connection: "mysql://user:password@database.internal/app",
      },
      projectId: "project_1",
    });

    expect(wait).toMatchObject({
      code: "resource_policy_invalid",
      waitingReason: "resource_policy_invalid",
      repairAction: "通过执行网关核对项目执行资源后重试",
      configurationVersion: "policy:sha256:resource",
    });
    expect(wait).not.toHaveProperty("readinessEvidence");
    expect(JSON.stringify(wait)).not.toContain("must-not-leak");
    expect(JSON.stringify(wait)).not.toContain("password");
  });

  it("projects only a bounded ResourcePolicy summary with a canonical digest", () => {
    const summary = buildProjectResourcePolicySummary(policy);

    expect(summary).toEqual({
      schemaVersion: 1,
      digest: projectResourcePolicyDigest(policy),
      workerPoolCount: 1,
      limits: policy.limits,
      networkMode: "none",
      assetKinds: ["image", "text"],
      secretScopes: ["project"],
      approval: policy.approval,
    });
    expect(JSON.stringify(summary)).not.toMatch(/token|password|repository|environment|connection/iu);
  });

  it("projects a Worker Pool without owner ids, tokens, instances, or configuration", () => {
    const summary = buildWorkerPoolResourceSummary({
      id: poolId,
      ownerType: "company",
      companyId: "company_1",
      displayName: "视频渲染池",
      status: "active",
      health: "degraded",
      maxConcurrentRuns: 8,
      currentRuns: 3,
      capacity: 12,
      tokenVersion: 7,
      configuration: { environment: { API_TOKEN: "must-not-leak" } },
    });

    expect(summary).toEqual({
      id: poolId,
      ownerType: "company",
      displayName: "视频渲染池",
      status: "active",
      health: "degraded",
      capacity: { maxConcurrentRuns: 8, currentRuns: 3, availableRuns: 12 },
    });
    expect(JSON.stringify(summary)).not.toMatch(/company_1|token|configuration|environment/iu);
  });

  it("treats an empty Worker Pool list as no available Worker", () => {
    expect(resolveProjectResourceDecision(decisionInput(), {
      ...policy,
      allowedWorkerPoolIds: [],
    })).toEqual({
      allowed: false,
      reason: "worker_pool_not_allowed",
      repairAction: "为项目选择并授权一个公司 Worker Pool",
    });
  });

  it("allows a same-company Worker explicitly authorized by the project", () => {
    expect(resolveProjectResourceDecision(decisionInput(), policy)).toEqual({ allowed: true });
  });

  it("rejects a Worker outside the project allowlist", () => {
    expect(resolveProjectResourceDecision(decisionInput({ workerPoolId: otherPoolId }), policy))
      .toMatchObject({ allowed: false, reason: "worker_pool_not_allowed" });
  });

  it("rejects a Worker from another company even when its Pool ID is allowlisted", () => {
    expect(resolveProjectResourceDecision(decisionInput({ workerCompanyId: "company_2" }), policy))
      .toMatchObject({ allowed: false, reason: "worker_pool_not_allowed" });
  });

  it("rejects a Worker that cannot provide enough capacity even when it is healthy", () => {
    expect(resolveProjectResourceDecision(decisionInput({
      worker: { ...decisionInput().worker, cpu: 1 },
    }), policy)).toMatchObject({ allowed: false, reason: "resource_limit_exceeded" });
    expect(resolveProjectResourceDecision(decisionInput({
      worker: { ...decisionInput().worker, gpu: 0 },
      required: { ...decisionInput().required, gpu: 1 },
    }), policy)).toMatchObject({ allowed: false, reason: "resource_limit_exceeded" });
    expect(resolveProjectResourceDecision(decisionInput({
      worker: { ...decisionInput().worker, diskMb: 10_240 },
    }), policy)).toMatchObject({ allowed: false, reason: "resource_limit_exceeded" });
  });

  it("fails closed on unknown Worker health instead of assuming idle", () => {
    expect(resolveProjectResourceDecision(decisionInput({
      worker: { ...decisionInput().worker, health: "unknown" },
    }), policy)).toMatchObject({ allowed: false, reason: "worker_pool_not_allowed" });
  });

  it("does not treat node asset requirements as Worker-supported asset capabilities", () => {
    const projectPolicy = {
      ...policy,
      dataBoundaries: {
        ...policy.dataBoundaries,
        allowedAssetKinds: ["text", "image"],
      },
    };

    expect(resolveProjectResourceDecision(decisionInput({
      worker: { ...decisionInput().worker, assetKinds: ["text"] },
      required: { ...decisionInput().required, assetKinds: ["image"] },
    }), projectPolicy)).toMatchObject({ allowed: false, reason: "resource_limit_exceeded" });
  });

  it("checks execution duration and cost against project budgets without inventing Worker capacity facts", () => {
    expect(resolveProjectResourceDecision(decisionInput({
      required: {
        ...decisionInput().required,
        durationMs: 4_000_000,
        costUsd: 2,
      },
    }), policy)).toMatchObject({ allowed: false, reason: "resource_limit_exceeded" });
    expect(resolveProjectResourceDecision(decisionInput({
      required: {
        ...decisionInput().required,
        durationMs: 300_000,
        costUsd: 2,
      },
    }), policy)).toEqual({ allowed: true });
  });

  it("requires the exact package version, digest and node type", () => {
    const packagePolicy = {
      ...policy,
      allowedPackageVersions: [{ packageId: "io.example.video", version: "1.2.3", digest, nodeType: "io.example.video.trim@1" }],
    };
    const installed = {
      packageId: "io.example.video",
      version: "1.2.3",
      digest,
      nodeType: "io.example.video.trim@1",
      protocolVersion: 1 as const,
    };

    expect(resolveProjectResourceDecision(decisionInput({
      worker: { ...decisionInput().worker, packages: [installed] },
      required: { ...decisionInput().required, packages: [installed] },
    }), packagePolicy)).toEqual({ allowed: true });
    expect(resolveProjectResourceDecision(decisionInput({
      worker: { ...decisionInput().worker, packages: [{ ...installed, digest: `sha256:${"d".repeat(64)}` }] },
      required: { ...decisionInput().required, packages: [installed] },
    }), packagePolicy)).toMatchObject({ allowed: false, reason: "worker_capability_mismatch" });
  });

  it.each([
    ["cpu", { cpu: 9 }],
    ["gpu", { gpu: 2 }],
    ["memory", { memoryMb: 20_000 }],
    ["disk", { diskMb: 200_000 }],
    ["duration", { durationMs: 4_000_000 }],
    ["cost", { costUsd: 11 }],
  ])("rejects a Worker that exceeds the project %s limit", (_name, required) => {
    expect(resolveProjectResourceDecision(decisionInput({
      required: { ...decisionInput().required, ...required },
    }), policy)).toMatchObject({ allowed: false, reason: "resource_limit_exceeded" });
  });

  it("enforces an explicit network allowlist", () => {
    const networkPolicy = {
      ...policy,
      network: { mode: "allowlisted" as const, targets: [{ host: "git.internal", port: 443, protocol: "https" as const }] },
    };

    expect(resolveProjectResourceDecision(decisionInput({
      required: { ...decisionInput().required, networkTargets: [{ host: "git.internal", port: 443, protocol: "https" }] },
      worker: { ...decisionInput().worker, networkTargets: [{ host: "git.internal", port: 443, protocol: "https" }] },
    }), networkPolicy)).toEqual({ allowed: true });
    expect(resolveProjectResourceDecision(decisionInput({
      required: { ...decisionInput().required, networkTargets: [{ host: "database.internal", port: 3306, protocol: "tcp" }] },
    }), networkPolicy)).toMatchObject({ allowed: false, reason: "network_not_allowed" });
  });

  it("rejects a target the project allows but the Worker cannot reach", () => {
    const networkPolicy = {
      ...policy,
      network: { mode: "allowlisted" as const, targets: [{ host: "git.internal", port: 443, protocol: "https" as const }] },
    };

    expect(resolveProjectResourceDecision(decisionInput({
      required: { ...decisionInput().required, networkTargets: [{ host: "git.internal", port: 443, protocol: "https" }] },
      worker: {
        ...decisionInput().worker,
        networkTargets: [{ host: "other.internal", port: 443, protocol: "https" }],
      },
    }), networkPolicy)).toMatchObject({
      allowed: false,
      reason: "network_not_allowed",
      repairAction: "在 Worker 打通节点所需的网络目标后重试",
    });
  });

  it("keeps Worker observations from silently standing in for node requirements", () => {
    expect(resolveProjectResourceDecision(decisionInput({
      worker: {
        ...decisionInput().worker,
        assetKinds: ["text", "image"],
        secretScopes: ["project", "company"],
      },
      required: {
        ...decisionInput().required,
        assetKinds: ["video"],
        secretScopes: ["company"],
      },
    }), policy)).toMatchObject({ allowed: false, reason: "data_boundary_violation" });
  });

  it("rejects data outside the project asset and secret boundaries", () => {
    expect(resolveProjectResourceDecision(decisionInput({
      required: { ...decisionInput().required, assetKinds: ["video"] },
    }), policy)).toMatchObject({ allowed: false, reason: "data_boundary_violation" });
    expect(resolveProjectResourceDecision(decisionInput({
      required: { ...decisionInput().required, secretScopes: ["company"] },
    }), policy)).toMatchObject({ allowed: false, reason: "data_boundary_violation" });
  });

  it("returns a stable repair action for invalid persisted policy", () => {
    expect(resolveProjectResourceDecision(decisionInput(), {
      ...policy,
      schemaVersion: 2,
    } as unknown as ProjectResourcePolicy)).toEqual({
      allowed: false,
      reason: "resource_policy_invalid",
      repairAction: "重新保存项目资源策略后重试",
    });
  });

  it("fingerprints a parsed policy independently of object key and list order", () => {
    const reordered = {
      approval: { requiredForProduction: true, requiredForNewPermissions: true },
      dataBoundaries: {
        allowedSecretScopes: ["project"],
        allowedAssetKinds: ["image", "text"],
        desktopCrossProjectRead: false,
      },
      network: { targets: [], mode: "none" },
      limits: {
        maxCostUsd: 10,
        maxDurationMs: 3_600_000,
        maxGpu: 1,
        maxDiskMb: 102_400,
        maxMemoryMb: 16_384,
        maxCpu: 8,
        maxConcurrency: 2,
      },
      allowedPackageVersions: [],
      allowedWorkerPoolIds: [poolId],
      schemaVersion: 1,
    };

    expect(projectResourcePolicyDigest(reordered)).toBe(projectResourcePolicyDigest(policy));
    expect(projectResourcePolicyDigest(reordered)).toMatch(/^sha256:[a-f0-9]{64}$/u);
  });
});
