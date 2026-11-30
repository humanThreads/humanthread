import { describe, expect, it } from "vitest";

import {
  deriveGatewayId,
  gatewayCredentialMetadataSchema,
  gatewayCredentialRequirementSchema,
  gatewayEventSchema,
  gatewayHaGroupSchema,
  gatewayNodeSchema,
  gatewayTaskIntentSchema,
  gatewayUsageEventSchema,
} from "./local-gateway";
import * as shared from "./index";

const md5A = "a".repeat(32);
const md5B = "b".repeat(32);
const now = "2026-10-28T10:00:00.000Z";

const haGroup = {
  id: md5A,
  companyId: "company_1",
  displayName: "主网关组",
  status: "ready" as const,
  endpointHints: ["https://gateway-a.internal"],
  configVersion: 3,
  createdAt: now,
  updatedAt: now,
};

const node = {
  id: md5A,
  haGroupId: md5B,
  deviceId: md5A,
  publicKey: "fixture-public-key-is-not-a-secret",
  fingerprint: `sha256:${"c".repeat(64)}`,
  endpoint: "https://gateway-a.internal",
  role: "leader" as const,
  epoch: 7,
  status: "online" as const,
  lastSeenAt: now,
};

const taskIntent = {
  taskId: "task_1",
  projectId: "project_1",
  projectSlug: "humanthread",
  loopRunId: "run_1",
  haGroupId: md5A,
  budgetVersion: 2,
  modelRouteRef: "route-video-v1",
  modelPolicy: {
    provider: "openai",
    model: "video-planner",
    fallback: "compatible_channel_only" as const,
  },
  workflowVersionRef: "workflow-v4",
  pluginVersionRefs: ["io.humanthread.video@1.0.0"],
  credentialRequirements: [
    { name: "PROJECT_DATABASE_URL", purpose: "database", version: 4 },
  ],
  taskShortId: "HT100001",
  priority: 10,
  idempotencyKey: "intent-1",
};

const event = {
  id: md5A,
  companyId: "company_1",
  gatewayId: md5B,
  sequence: 8,
  idempotencyKey: "event-1",
  type: "task.blocked" as const,
  taskId: "task_1",
  occurredAt: now,
  payload: { reason: "blocked_budget" },
};

const usage = {
  id: md5A,
  companyId: "company_1",
  gatewayId: md5B,
  idempotencyKey: "usage-1",
  taskId: "task_1",
  attemptId: "attempt_1",
  requestId: "request_1",
  model: "video-planner",
  channelRef: "channel-1",
  inputTokens: 1_200,
  outputTokens: 300,
  costUsd: 0.42,
  measurement: "exact" as const,
  budgetVersion: 2,
  occurredAt: now,
};

const credentialMetadata = {
  id: md5A,
  companyId: "company_1",
  projectId: "project_1",
  haGroupId: md5B,
  name: "PROJECT_DATABASE_URL",
  purpose: "database" as const,
  version: 4,
  fingerprint: `sha256:${"d".repeat(64)}`,
  status: "configured" as const,
  updatedAt: now,
};

const credentialRequirement = {
  name: "DATABASE_URL",
  purpose: "database" as const,
  executionTargets: ["worker"] as const,
  status: "missing" as const,
  revision: 2,
  sourceType: "humanthread" as const,
  reference: "DATABASE_URL",
};

describe("local gateway shared contracts", () => {
  it("accepts non-secret gateway group, node, intent, event, usage and credential metadata", () => {
    expect(gatewayHaGroupSchema.safeParse(haGroup).success).toBe(true);
    expect(gatewayNodeSchema.safeParse(node).success).toBe(true);
    expect(gatewayTaskIntentSchema.safeParse(taskIntent).success).toBe(true);
    expect(gatewayEventSchema.safeParse(event).success).toBe(true);
    expect(gatewayUsageEventSchema.safeParse(usage).success).toBe(true);
    expect(gatewayCredentialMetadataSchema.safeParse(credentialMetadata).success).toBe(true);
    expect(gatewayCredentialRequirementSchema.safeParse(credentialRequirement).success).toBe(true);
  });

  it("rejects a token bootstrap field in every gateway read model", () => {
    for (const [schema, value] of [
      [gatewayHaGroupSchema, haGroup],
      [gatewayNodeSchema, node],
      [gatewayTaskIntentSchema, taskIntent],
      [gatewayEventSchema, event],
      [gatewayUsageEventSchema, usage],
      [gatewayCredentialMetadataSchema, credentialMetadata],
      [gatewayCredentialRequirementSchema, credentialRequirement],
    ] as const) {
      expect(schema.safeParse({ ...value, bootstrapToken: "fixture-token" }).success).toBe(false);
    }
  });

  it("rejects recoverable credential material from task intents and credential metadata", () => {
    for (const field of ["apiKey", "environment", "credentialValue", "encryptedValue"]) {
      expect(gatewayTaskIntentSchema.safeParse({ ...taskIntent, [field]: "fixture-secret" }).success).toBe(false);
      expect(gatewayCredentialMetadataSchema.safeParse({
        ...credentialMetadata,
        [field]: "fixture-secret",
      }).success).toBe(false);
      expect(gatewayCredentialRequirementSchema.safeParse({
        ...credentialRequirement,
        [field]: "fixture-secret",
      }).success).toBe(false);
    }
  });

  it("preserves a pinned model site and rejects non-digest values and secret material", () => {
    const modelPolicy = { ...taskIntent.modelPolicy, siteId: md5A };
    expect(gatewayTaskIntentSchema.parse({ ...taskIntent, modelPolicy }).modelPolicy).toEqual(modelPolicy);
    for (const siteId of ["", md5A.toUpperCase(), "https://measure.invalid", null]) {
      expect(gatewayTaskIntentSchema.safeParse({ ...taskIntent, modelPolicy: { ...modelPolicy, siteId } }).success).toBe(false);
    }
    expect(gatewayTaskIntentSchema.safeParse({ ...taskIntent, modelPolicy: { ...modelPolicy, apiKey: "fixture-secret" } }).success).toBe(false);
    expect(gatewayTaskIntentSchema.parse(taskIntent).modelPolicy).toEqual(taskIntent.modelPolicy);
  });

  it("requires stable non-empty identities and a compatible-model-only fallback", () => {
    expect(gatewayNodeSchema.safeParse({ ...node, deviceId: "" }).success).toBe(false);
    expect(gatewayTaskIntentSchema.safeParse({
      ...taskIntent,
      modelPolicy: { ...taskIntent.modelPolicy, fallback: "any_available_model" },
    }).success).toBe(false);
    expect(gatewayUsageEventSchema.safeParse({ ...usage, costUsd: -0.01 }).success).toBe(false);
  });

  it("creates fixed-width lowercase MD5 identifiers for every new gateway relation", () => {
    const first = deriveGatewayId("gateway-node", "opaque-node-1");
    const second = deriveGatewayId("gateway-node", "opaque-node-1");
    const other = deriveGatewayId("gateway-node", "opaque-node-2");
    const otherKind = deriveGatewayId("gateway-ha-group", "opaque-node-1");

    expect(first).toMatch(/^[a-f0-9]{32}$/u);
    expect(second).toBe(first);
    expect(other).not.toBe(first);
    expect(otherKind).not.toBe(first);
    expect(() => deriveGatewayId("", "opaque-node-1")).toThrow(/kind/u);
    expect(() => deriveGatewayId("gateway-node", " ")).toThrow(/opaqueId/u);
  });

  it("exports the stable U1 contract from the shared package entry point", () => {
    for (const name of [
      "gatewayHaGroupSchema",
      "gatewayNodeSchema",
      "gatewayTaskIntentSchema",
      "gatewayEventSchema",
      "gatewayUsageEventSchema",
      "gatewayCredentialMetadataSchema",
      "gatewayCredentialRequirementSchema",
      "gatewayAssignmentSchema",
      "deriveGatewayId",
    ]) {
      expect(shared).toHaveProperty(name);
    }
  });
});
