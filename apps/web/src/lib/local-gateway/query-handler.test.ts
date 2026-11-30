import { generateKeyPairSync, sign } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { listAvailableWorkerImages, listGatewayApprovals, listGatewayBoundProjects, listGatewayModelSiteProjections, listGatewayTaskIntents, readGatewayExecutionAssignment } from "@humanthread/db";

import {
  gatewayRequestBodyDigest,
  gatewayRequestSigningMessage,
  verifyGatewayRequest,
} from "./device-auth";
import { platformGatewayCompanyDigest } from "./platform-auth";
import { handleSignedGatewayQuery } from "./query-handler";

vi.mock("@humanthread/db", () => ({
  prisma: {},
  listGatewayTaskIntents: vi.fn(),
  listGatewayApprovals: vi.fn(),
  listGatewayBoundProjects: vi.fn(),
  listAvailableWorkerImages: vi.fn(),
  listGatewayModelSiteProjections: vi.fn(),
  readGatewayExecutionAssignment: vi.fn(),
}));

const NOW = new Date("2026-10-28T12:00:00.000Z");
const GATEWAY_ID = "a".repeat(32);
const COMPANY_ID = "company_a";
const keys = generateKeyPairSync("ed25519");

function signedRequest(
  path: string,
  options: { requestPath?: string; signedPath?: string } = {},
) {
  const body = "";
  const canonical = {
    method: "GET",
    path: options.signedPath ?? path,
    bodyDigest: gatewayRequestBodyDigest(body),
    timestamp: NOW.toISOString(),
    nonce: "nonce-0000000002",
    sequence: 6,
  };
  return new Request(`https://platform.example${options.requestPath ?? path}`, {
    method: "GET",
    headers: {
      "x-gateway-id": GATEWAY_ID,
      "x-gateway-timestamp": canonical.timestamp,
      "x-gateway-nonce": canonical.nonce,
      "x-gateway-sequence": String(canonical.sequence),
      "x-gateway-signature": sign(
        null,
        Buffer.from(gatewayRequestSigningMessage(canonical), "utf8"),
        keys.privateKey,
      ).toString("base64url"),
    },
  });
}

function dependencies(authenticate?: ReturnType<typeof vi.fn>) {
  return {
    authenticate: authenticate ?? vi.fn().mockResolvedValue({
      ok: true,
      gatewayId: GATEWAY_ID,
      haGroupId: "b".repeat(32),
      companyDigest: platformGatewayCompanyDigest(COMPANY_ID),
      sequence: 6,
    }),
    companyDigest: platformGatewayCompanyDigest,
    now: () => NOW,
  } as never;
}

describe("signed local gateway query routes", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns only non-secret task intents for the signed company and gateway", async () => {
    vi.mocked(listGatewayTaskIntents).mockResolvedValue([{
      taskId: "task_1",
      projectId: "project_1",
      projectSlug: "humanthread",
      loopRunId: "loop_run_1",
      haGroupId: "b".repeat(32),
      budgetVersion: 1,
      budgetLimitMicroUsd: 0,
      modelRouteRef: "route-1",
      modelPolicy: { provider: "fixture", model: "fixture", fallback: "compatible_channel_only" },
      workflowVersionRef: "workflow-1",
      pluginVersionRefs: [],
      credentialRequirements: [],
      taskShortId: "HT100001",
      priority: 10,
      idempotencyKey: "intent-1",
    }]);
    const response = await handleSignedGatewayQuery(
      signedRequest(`/api/gateway/task-intents?companyId=${COMPANY_ID}`),
      dependencies(),
    );

    expect(response.status).toBe(200);
    const text = await response.text();
    expect(JSON.parse(text)).toMatchObject({ ok: true, result: [{ taskId: "task_1" }] });
    expect(text).not.toMatch(/apiKey|privateKey|bootstrapToken|environment|credentialValue|encryptedValue/u);
    expect(listGatewayTaskIntents).toHaveBeenCalledWith({
      gatewayId: GATEWAY_ID,
      companyId: COMPANY_ID,
      now: NOW,
    });
  });

  it("returns pending approvals without task payload material", async () => {
    vi.mocked(listGatewayApprovals).mockResolvedValue([{
      taskId: "task_1",
      budgetVersion: 1,
      status: "pending",
    }]);
    const response = await handleSignedGatewayQuery(
      signedRequest(`/api/gateway/approvals?companyId=${COMPANY_ID}`),
      dependencies(),
    );
    await expect(response.json()).resolves.toEqual({
      ok: true,
      result: [{ taskId: "task_1", budgetVersion: 1, status: "pending" }],
    });
  });

  it("returns only projects bound to the authenticated gateway and company", async () => {
    vi.mocked(listGatewayBoundProjects).mockResolvedValue([{
      projectId: "project_1",
      name: "交付平台",
      configVersion: 3,
      credentialRequirements: [{
        name: "DATABASE_URL",
        purpose: "database",
        executionTargets: ["worker"],
        status: "missing",
        revision: 2,
        sourceType: "humanthread",
        reference: "DATABASE_URL",
      }],
    }]);
    const response = await handleSignedGatewayQuery(
      signedRequest(`/api/gateway/project-bindings?companyId=${COMPANY_ID}`),
      dependencies(),
    );

    expect(response.status).toBe(200);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({
      ok: true,
      result: [{
        projectId: "project_1",
        name: "交付平台",
        configVersion: 3,
        credentialRequirements: [{
          name: "DATABASE_URL",
          purpose: "database",
          executionTargets: ["worker"],
          status: "missing",
          revision: 2,
          sourceType: "humanthread",
          reference: "DATABASE_URL",
        }],
      }],
    });
    expect(text).not.toMatch(/apiKey|privateKey|token|password|environment/u);
    expect(listGatewayBoundProjects).toHaveBeenCalledWith({
      gatewayId: GATEWAY_ID,
      companyId: COMPANY_ID,
    });
  });

  it("returns only platform and registered-company Worker images to a signed gateway", async () => {
    vi.mocked(listAvailableWorkerImages).mockResolvedValue([{
      id: "a".repeat(32),
      ownerType: "platform",
      companyId: null,
      name: "标准 Worker",
      repository: "registry.internal/worker",
      versions: [{
        id: "b".repeat(32),
        tag: "20261103",
        digest: `sha256:${"c".repeat(64)}`,
        publishedAt: null,
      }],
    }]);

    const response = await handleSignedGatewayQuery(
      signedRequest(`/api/gateway/worker-images?companyId=${COMPANY_ID}`),
      dependencies(),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      sources: [{ ownerType: "platform", name: "标准 Worker" }],
    });
    expect(listAvailableWorkerImages).toHaveBeenCalledWith({ companyId: COMPANY_ID });
  });

  it("returns only redacted model-site inventory for the authenticated gateway", async () => {
    vi.mocked(listGatewayModelSiteProjections).mockResolvedValue([{
      siteId: "8".repeat(32),
      scopeRef: "9".repeat(32),
      name: "Primary OpenAI",
      provider: "openai",
      protocol: "openai_responses",
      health: "healthy",
      models: ["gpt-5.2"],
      configVersion: 4,
    }]);

    const response = await handleSignedGatewayQuery(
      signedRequest(`/api/gateway/model-sites?companyId=${COMPANY_ID}`),
      dependencies(),
    );

    expect(response.status).toBe(200);
    const text = await response.text();
    expect(JSON.parse(text)).toMatchObject({
      ok: true,
      result: [{ siteId: "8".repeat(32), models: ["gpt-5.2"] }],
    });
    expect(text).not.toMatch(/endpoint|apiKey|credential|projectId/iu);
    expect(listGatewayModelSiteProjections).toHaveBeenCalledWith({
      gatewayId: GATEWAY_ID,
      companyId: COMPANY_ID,
    });
  });

  it("rejects a forged company query for model sites before reading the projection", async () => {
    const response = await handleSignedGatewayQuery(
      signedRequest("/api/gateway/model-sites?companyId=company_b"),
      dependencies(),
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ errorCode: "gateway_company_mismatch" });
    expect(listGatewayModelSiteProjections).not.toHaveBeenCalled();
  });

  it("rejects a forged company query for Worker images before reading the catalog", async () => {
    const response = await handleSignedGatewayQuery(
      signedRequest("/api/gateway/worker-images?companyId=company_b"),
      dependencies(),
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ errorCode: "gateway_company_mismatch" });
    expect(listAvailableWorkerImages).not.toHaveBeenCalled();
  });

  it("rejects a company query that differs from the registered node", async () => {
    const response = await handleSignedGatewayQuery(
      signedRequest("/api/gateway/task-intents?companyId=company_b"),
      dependencies(),
    );
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ errorCode: "gateway_company_mismatch" });
    expect(listGatewayTaskIntents).not.toHaveBeenCalled();
  });

  it("authenticates the query string before accepting a filtered intent response", async () => {
    const keyPair = generateKeyPairSync("ed25519");
    const authenticate = vi.fn(async ({ body, request }: { body: string; request: Request }) => {
      const url = new URL(request.url);
      return verifyGatewayRequest({
        publicKey: keyPair.publicKey.export({ format: "pem", type: "spki" }).toString(),
        method: request.method,
        path: `${url.pathname}${url.search}`,
        bodyDigest: gatewayRequestBodyDigest(body),
        timestamp: request.headers.get("x-gateway-timestamp") ?? "",
        nonce: request.headers.get("x-gateway-nonce") ?? "",
        sequence: Number(request.headers.get("x-gateway-sequence")),
        signature: request.headers.get("x-gateway-signature") ?? "",
        lastSequence: 5,
        now: NOW,
        nonceStore: { consume: async () => true },
      });
    });
    vi.mocked(listGatewayTaskIntents).mockResolvedValue([]);

    const response = await handleSignedGatewayQuery(
      signedRequest(
        `/api/gateway/task-intents?companyId=${COMPANY_ID}`,
        { requestPath: "/api/gateway/task-intents?companyId=company_b" },
      ),
      dependencies(authenticate),
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({ errorCode: "invalid_signature" });
    expect(listGatewayTaskIntents).not.toHaveBeenCalled();
  });

  it("publishes a secret-free gateway execution assignment for the signed company", async () => {
    vi.mocked(readGatewayExecutionAssignment).mockResolvedValue({
      taskId: "task_1",
      projectId: "project_1",
      projectSlug: "humanthread",
      taskShortId: "HT100001",
      agentRunId: "agent_run_1",
      loopRunId: "loop_run_1",
      loopNodeRunId: "loop_node_run_1",
      loopNodeAttemptId: "loop_node_attempt_1",
      attemptNo: 1,
      leaseGeneration: 2,
      acceptedThroughSequence: 7,
      credentialRequirements: [{ name: "DATABASE_URL", purpose: "database", version: 2 }],
      modelPolicy: { provider: "fixture-provider", model: "fixture-model", siteId: "d".repeat(32), fallback: "compatible_channel_only" },
      workflowVersionRef: "workflow-1",
      pluginVersionRefs: [],
      bindingSnapshot: {
        workerExecution: {
          workerRepositoryUrl: "https://gitlab.internal/openclaw/humanthread.git",
          workerBranchPolicy: { allowedBranches: ["task/*"] },
          workerStageConfigurations: {
            implement: { siteId: "site-1", provider: "legacy-provider", model: "legacy-model", reasoningEffort: "high" },
          },
        },
      },
      executionSnapshot: { target: { type: "execution_gateway" } },
      grantSnapshot: { automationGrantIds: [], grants: [] },
      task: {
        id: "task_1",
        title: "实现网关执行",
        description: "执行网关下发",
        contentMarkdown: "把网关执行跑起来",
        taskBranch: "task/task-1",
        taskNumber: 1,
        shortId: "HT100001",
        createdAt: NOW,
        project: { productionBranch: "main", stagingBranch: "staging" },
      },
      node: {
        key: "implement",
        label: "实现开发",
        promptTemplate: "实现这个任务",
        requiredCapabilities: ["gpu"],
      },
      inputSnapshot: { goal: "deliver" },
    });

    const response = await handleSignedGatewayQuery(
      signedRequest(`/api/gateway/execution-assignments?companyId=${COMPANY_ID}&taskId=task_1`),
      dependencies(),
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      ok: true,
      result: {
        assignment: {
          schemaVersion: 1,
          workerKind: "linux",
          taskId: "task_1",
          agentRunId: "agent_run_1",
          loopRunId: "loop_run_1",
          loopNodeRunId: "loop_node_run_1",
          loopNodeAttemptId: "loop_node_attempt_1",
          attemptNo: 1,
          leaseGeneration: 2,
          acceptedThroughSequence: 7,
          executionCredentials: { apiKey: "" },
          executionContext: {
            repository: {
              url: "https://gitlab.internal/openclaw/humanthread.git",
              branch: "task/task-1",
              branchPolicy: { allowedBranches: ["task/*"] },
            },
            modelPolicy: {
              provider: "fixture-provider",
              model: "fixture-model",
              siteId: "d".repeat(32),
              fallback: "compatible_channel_only",
            },
            deliveryPolicy: { requireGitDelivery: true },
            resources: { gpu: true, unityBuild: false },
          },
          credentialRequirements: [{ name: "DATABASE_URL", purpose: "database", version: 2 }],
        },
      },
    });
    const text = JSON.stringify(body);
    expect(text).toContain("实现这个任务");
    expect(text).not.toMatch(/privateKey|password|credentialValue|encryptedValue|bootstrapToken/u);
    expect(readGatewayExecutionAssignment).toHaveBeenCalledWith({
      gatewayId: GATEWAY_ID,
      companyId: COMPANY_ID,
      taskId: "task_1",
    });
  });

  it("returns a stable pending code while the platform has not activated the gateway Run", async () => {
    vi.mocked(readGatewayExecutionAssignment).mockResolvedValue({
      code: "gateway_execution_assignment_pending",
    });

    const response = await handleSignedGatewayQuery(
      signedRequest(`/api/gateway/execution-assignments?companyId=${COMPANY_ID}&taskId=task_1`),
      dependencies(),
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      errorCode: "gateway_execution_assignment_pending",
    });
  });

  it("does not leak another company's execution assignment", async () => {
    vi.mocked(readGatewayExecutionAssignment).mockRejectedValue(
      Object.assign(new Error("Gateway is unavailable"), { code: "gateway_not_found" }),
    );

    const response = await handleSignedGatewayQuery(
      signedRequest(`/api/gateway/execution-assignments?companyId=${COMPANY_ID}&taskId=task_1`),
      dependencies(),
    );

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ ok: false, errorCode: "gateway_not_found" });
  });

  it("rejects an execution assignment query without a task id", async () => {
    const response = await handleSignedGatewayQuery(
      signedRequest(`/api/gateway/execution-assignments?companyId=${COMPANY_ID}`),
      dependencies(),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ errorCode: "validation_failed" });
    expect(readGatewayExecutionAssignment).not.toHaveBeenCalled();
  });
});
