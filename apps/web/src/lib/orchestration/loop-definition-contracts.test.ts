import { describe, expect, it } from "vitest";
import {
  createLoopDraftRequestSchema,
  disableLoopBindingRequestSchema,
  loopApiError,
  loopBindingRequestSchema,
  projectWorkerResourceRequestSchema,
  loopDefinitionLifecycleRequestSchema,
} from "./loop-definition-contracts";
import { LOOP_CONFIGURATION_WAIT_DTO_SCHEMA_VERSION, buildLoopConfigurationWaitDto } from "@humanthread/shared";

describe("Loop permission repair contracts", () => {
  it("returns a stable, repairable denial without exposing credentials or topology", () => {
    const error = Object.assign(new Error("Resource policy denied"), {
      code: "resource_policy_invalid",
      projectId: "project_1",
      configurationVersion: "policy:sha256:resource",
      credentials: { token: "must-not-leak" },
      connection: "postgresql://user:password@database.internal/app",
    });

    const response = loopApiError(error);

    expect(response).toEqual({
      status: 409,
      body: {
        ok: false,
        code: "resource_policy_invalid",
        error: "项目资源策略无效，请重新保存策略后继续。",
        repair: {
          schemaVersion: LOOP_CONFIGURATION_WAIT_DTO_SCHEMA_VERSION,
          code: "resource_policy_invalid",
          waitingReason: "resource_policy_invalid",
          repairAction: "通过执行网关核对项目执行资源后重试",
          configurationVersion: "policy:sha256:resource",
          repairRoute: "/projects/project_1/settings?tab=overview",
        },
      },
    });
    expect(JSON.stringify(response)).not.toContain("must-not-leak");
    expect(JSON.stringify(response)).not.toContain("password");
  });

  it("keeps permission without a resource-policy reason as a generic forbidden response", () => {
    expect(loopApiError(Object.assign(new Error("Project access denied"), { code: "authorization_denied" }))).toEqual({
      status: 403,
      body: { ok: false, code: "authorization_denied", error: "Project access denied" },
    });
  });

  it("locks the permission repair shape to the shared wait projection", () => {
    expect(buildLoopConfigurationWaitDto({
      waitingReason: "network_not_allowed",
      configurationVersion: "policy:sha256:resource",
      projectId: "project_1",
    })).toMatchObject({
      code: "network_not_allowed",
      repairRoute: "/projects/project_1/settings?tab=overview",
      configurationVersion: "policy:sha256:resource",
    });
  });
});

const request = {
  commandId: "bind_1",
  loopDefinitionId: "loop_1",
  activeVersionId: "version_1",
  status: "enabled",
  triggerPolicy: { manual: true, taskEvents: [] },
  parameterOverrides: {},
  notificationPolicy: {},
  automationGrantIds: [],
  allowedAgentProfileIds: ["profile_codex"],
  allowedProviders: ["codex"],
};

describe("Loop binding contracts", () => {
  it("accepts strict logical profile and provider allowlists", () => {
    expect(loopBindingRequestSchema.parse(request)).toMatchObject({
      allowedAgentProfileIds: ["profile_codex"],
      allowedProviders: ["codex"],
    });
    expect(loopBindingRequestSchema.safeParse({ ...request, localPath: "/tmp/project" }).success).toBe(false);
  });

  it("accepts only a command, binding, and required version when disabling a binding", () => {
    expect(disableLoopBindingRequestSchema.parse({
      commandId: "disable_1",
      bindingId: "binding_1",
      expectedVersion: 2,
    })).toEqual({ commandId: "disable_1", bindingId: "binding_1", expectedVersion: 2 });
    expect(disableLoopBindingRequestSchema.safeParse({
      commandId: "disable_1",
      bindingId: "binding_1",
    }).success).toBe(false);
    expect(disableLoopBindingRequestSchema.safeParse({
      commandId: "disable_1",
      bindingId: "binding_1",
      expectedVersion: 2,
      status: "disabled",
    }).success).toBe(false);
  });

  it("keeps branch policy at the Project boundary", () => {
    const resourcePolicy = {
      schemaVersion: 1,
      allowedWorkerPoolIds: ["a".repeat(32)],
      allowedPackageVersions: [],
      limits: {
        maxConcurrency: 2,
        maxCpu: 8,
        maxMemoryMb: 16_384,
        maxGpu: 1,
        maxDurationMs: 3_600_000,
        maxCostUsd: 10,
      },
      network: { mode: "none", targets: [] },
      dataBoundaries: {
        allowedAssetKinds: ["text", "image"],
        desktopCrossProjectRead: false,
        allowedSecretScopes: ["project"],
      },
      approval: { requiredForNewPermissions: true, requiredForProduction: true },
    };
    const workerResource = {
      commandId: "worker_resource_1",
      expectedVersion: 1,
      workerPoolId: "a".repeat(32),
      resourcePolicy,
      workerRepositoryUrl: "https://git.example.com/acme/project.git",
      workerBranchPolicy: { allowedBranches: ["2026-HUMANTHR*"] },
    };
    expect(projectWorkerResourceRequestSchema.safeParse(workerResource).success).toBe(true);
    expect(projectWorkerResourceRequestSchema.safeParse({
      ...workerResource,
      workerBranchPolicy: { allowedBranches: ["feature name"] },
    }).success).toBe(false);
    expect(projectWorkerResourceRequestSchema.safeParse({
      ...workerResource,
      resourcePolicy: { ...resourcePolicy, allowedWorkerPoolIds: [] },
    }).success).toBe(false);
    expect(projectWorkerResourceRequestSchema.safeParse({
      ...workerResource,
      resourcePolicy: { ...resourcePolicy, allowedWorkerPoolIds: ["b".repeat(32)] },
    }).success).toBe(false);
    expect(projectWorkerResourceRequestSchema.safeParse({
      ...workerResource,
      resourcePolicy: { ...resourcePolicy, schemaVersion: 2 },
    }).success).toBe(false);
    expect(loopBindingRequestSchema.safeParse({
      ...request,
      workerStageConfigurations: {
        work: { siteId: "b".repeat(32), model: "configured-model", reasoningEffort: "high" },
      },
      workerPoolId: "a".repeat(32),
    }).success).toBe(false);
  });
});

describe("Loop draft graph contracts", () => {
  it("accepts v2 routing metadata without relaxing the strict v1 graph", () => {
    const graph = {
      schemaVersion: 2,
      inputSchema: { type: "object" },
      outputSchema: { type: "object" },
      limits: { maxStages: 3, maxRepeatCount: 1 },
      nodes: [
        { key: "start", type: "start", label: "Start" },
        { key: "work", type: "agent_action", label: "Work", executionTarget: "local", promptTemplate: "Do work" },
        { key: "end", type: "end", label: "End" },
      ],
      edges: [
        { id: "start-work", source: "start", target: "work", kind: "normal", outcome: "success" },
        { id: "work-end", source: "work", target: "end", kind: "normal", outcome: "success" },
      ],
      routingMetadata: { work: { responsibility: "Complete the work and produce evidence." } },
    };

    expect(createLoopDraftRequestSchema.parse({
      commandId: "create_v2",
      spaceId: "space_1",
      name: "V2 Loop",
      graph,
    }).graph).toEqual(graph);
    expect(createLoopDraftRequestSchema.safeParse({
      commandId: "create_v2_incomplete",
      spaceId: "space_1",
      name: "Incomplete V2 Loop",
      graph: { ...graph, routingMetadata: {} },
    }).success).toBe(true);
  });
});

describe("Loop creation contracts", () => {
  it("defaults legacy create requests to task scope", () => {
    expect(createLoopDraftRequestSchema.parse({
      commandId: "create_1",
      spaceId: "space_1",
      name: "Release",
      graph: {},
    }).scope).toBe("task");
  });

  it("accepts only archive or delete lifecycle modes", () => {
    expect(loopDefinitionLifecycleRequestSchema.parse({
      commandId: "archive_1",
      expectedRevision: 3,
      mode: "archive",
    })).toEqual({ commandId: "archive_1", expectedRevision: 3, mode: "archive" });
    expect(loopDefinitionLifecycleRequestSchema.safeParse({
      commandId: "delete_1",
      expectedRevision: 3,
      mode: "purge",
    }).success).toBe(false);
  });
});
