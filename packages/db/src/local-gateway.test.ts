import { createHash, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import {
  applyGatewayEventOnce,
  applyGatewayUsageOnce,
  bindGatewayProject,
  createGatewayTaskIntent,
  createGatewayBinding,
  deleteGatewayGroup,
  claimGatewayTaskIntent,
  completeGatewayTaskIntent,
  gatewayProjectDigest,
  flushPlatformOutbox,
  listGatewayGroups,
  recordGatewayHeartbeat,
  recordGatewayInventory,
  readGatewayManagementLaunchTarget,
  listGatewayBoundProjects,
  listGatewayModelSiteProjections,
  readGatewayProjectBinding,
  listGatewayTaskIntents,
  readGatewayExecutionAssignment,
  renameGatewayGroup,
  registerGateway,
  reissueGatewayBinding,
  revokeGatewayNode,
  unbindGatewayProject,
  type LocalGatewayDependencies,
} from "./local-gateway";

const NOW = new Date("2026-10-28T12:00:00.000Z");
const COMPANY_A = "company_a";
const COMPANY_B = "company_b";
const GROUP_A = "a".repeat(32);
const GROUP_B = "b".repeat(32);
const NODE_A = "c".repeat(32);
const SLOT_A = "d".repeat(32);
const EVENT_A = "e".repeat(32);
const INTENT_A = "f".repeat(32);
const BINDING_TOKEN = "fixture-binding-reference-not-a-secret";

function digest(value: string): string {
  return createHash("md5").update(value).digest("hex");
}

function companyDigest(value: string): string {
  return digest(["gateway-company", value].join("\0"));
}

function tokenRow(state: { tokens: Map<string, Record<string, unknown>> }, token: string): Record<string, unknown> | undefined {
  const tokenHash = createHash("sha256").update(token).digest("hex");
  return [...state.tokens.values()].find((row) => row.tokenHash === tokenHash);
}

function fixture() {
  const groups = new Map<string, Record<string, unknown>>([
    [GROUP_A, {
      id: GROUP_A,
      companyDigest: companyDigest(COMPANY_A),
      displayName: "主网关组",
      status: "standby",
      endpointHints: [],
      configVersion: 1,
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
    }],
    [GROUP_B, {
      id: GROUP_B,
      companyDigest: companyDigest(COMPANY_B),
      displayName: "其他公司网关组",
      status: "ready",
      endpointHints: [],
      configVersion: 1,
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
    }],
  ]);
  const tokens = new Map<string, Record<string, unknown>>([[
    createHash("sha256").update(BINDING_TOKEN).digest("hex"),
    {
      id: "1".repeat(32),
      companyDigest: companyDigest(COMPANY_A),
      haGroupId: GROUP_A,
      tokenHash: createHash("sha256").update(BINDING_TOKEN).digest("hex"),
      roleHint: "leader",
      expiresAt: new Date("2026-10-28T12:30:00.000Z"),
      consumedAt: null,
      consumedNodeId: null,
      createdAt: NOW,
    },
  ]]);
  const nodes = new Map<string, Record<string, unknown>>();
  const eventInboxes = new Map<string, Record<string, unknown>>();
  const requestNonces = new Map<string, Record<string, unknown>>();
  const workers = new Map<string, Record<string, unknown>>();
  const modelSites = new Map<string, Record<string, unknown>>();
  const credentials = new Map<string, Record<string, unknown>>();
  const usages = new Map<string, Record<string, unknown>>();
  const intents = new Map<string, Record<string, unknown>>();
  const loopRuns = new Map<string, Record<string, unknown>>();
  const loopNodeRuns = new Map<string, Record<string, unknown>>();
  const loopNodeAttempts = new Map<string, Record<string, unknown>>();
  const agentRuns = new Map<string, Record<string, unknown>>();
  const loopVersions = new Map<string, Record<string, unknown>>();
  const tasks = new Map<string, Record<string, unknown>>([
    ["task_1", {
      id: "task_1",
      projectId: "project_1",
      status: "pending",
      statusCategory: "todo",
    }],
  ]);
  const projects = new Map<string, Record<string, unknown>>([
    ["project_1", {
      id: "project_1",
      companyId: COMPANY_A,
      ownerType: "company",
      name: "交付平台",
      environmentConfiguration: {
        schemaVersion: 1,
        entries: [{
          id: "1".repeat(32),
          name: "DATABASE_URL",
          purpose: "database",
          executionTargets: ["worker"],
          sourceType: "humanthread",
          reference: "DATABASE_URL",
          status: "missing",
          revision: 2,
          value: "must-not-leave-platform",
        }],
      },
    }],
    ["project_2", { id: "project_2", companyId: COMPANY_B, ownerType: "company", name: "其他公司项目" }],
  ]);
  const bindings = new Map<string, Record<string, unknown>>();
  const outbox = new Map<string, Record<string, unknown>>();
  const state = {
    nodeId: NODE_A,
    groups,
    tokens,
    nodes,
    eventInboxes,
    requestNonces,
    workers,
    modelSites,
    credentials,
    usages,
    intents,
    loopRuns,
    loopNodeRuns,
    loopNodeAttempts,
    agentRuns,
    loopVersions,
    tasks,
    projects,
    bindings,
    outbox,
  };

  function table<T extends Record<string, unknown>>(rows: Map<string, T>, primaryKey = "id") {
    return {
      findUnique: vi.fn(async ({ where }: { where: Record<string, unknown> }) => (
        [...rows.values()].find((row) => matches(row, flattenWhere(where))) ?? null
      )),
      findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => (
        [...rows.values()].find((row) => matches(row, flattenWhere(where))) ?? null
      )),
      findMany: vi.fn(async ({ where = {}, take = 100 }: { where?: Record<string, unknown>; take?: number } = {}) => (
        [...rows.values()].filter((row) => matches(row, flattenWhere(where))).slice(0, take)
      )),
      create: vi.fn(async ({ data }: { data: T }) => {
        rows.set(String(data[primaryKey]), data);
        return structuredClone(data);
      }),
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        let count = 0;
        for (const row of rows.values()) {
          if (!matches(row, flattenWhere(where))) continue;
          Object.assign(row, applyUpdate(row, data));
          count += 1;
        }
        return { count };
      }),
      deleteMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        let count = 0;
        for (const [key, row] of rows.entries()) {
          if (!matches(row, flattenWhere(where))) continue;
          rows.delete(key);
          count += 1;
        }
        return { count };
      }),
      delete: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        const entry = [...rows.entries()].find(([, row]) => matches(row, flattenWhere(where)));
        if (!entry) throw Object.assign(new Error("Record not found"), { code: "P2025" });
        rows.delete(entry[0]);
        return structuredClone(entry[1]);
      }),
      count: vi.fn(async ({ where }: { where: Record<string, unknown> }) => (
        [...rows.values()].filter((row) => matches(row, flattenWhere(where))).length
      )),
      upsert: vi.fn(async ({ where, create, update }: {
        where: Record<string, unknown>;
        create: T;
        update: Record<string, unknown>;
      }) => {
        const existing = [...rows.values()].find((row) => matches(row, flattenWhere(where)));
        if (!existing) {
          rows.set(String(create[primaryKey]), create);
          return structuredClone(create);
        }
        Object.assign(existing, applyUpdate(existing, update));
        return structuredClone(existing);
      }),
    };
  }

  const tx = {
    gatewayHaGroup: table(groups),
    gatewayBindingToken: table(tokens),
    gatewayNode: table(nodes),
    gatewayEventInbox: table(eventInboxes),
    gatewayRequestNonce: table(requestNonces),
    gatewayWorkerProjection: table(workers),
    gatewayModelSiteProjection: table(modelSites),
    gatewayCredentialProjection: table(credentials),
    gatewayUsageProjection: table(usages),
    gatewayTaskIntent: table(intents),
    loopRun: table(loopRuns),
    loopNodeRun: table(loopNodeRuns),
    loopNodeAttempt: table(loopNodeAttempts),
    agentRun: table(agentRuns),
    loopVersion: table(loopVersions),
    task: table(tasks),
    project: table(projects),
    gatewayProjectBinding: table(bindings),
    gatewayPlatformOutbox: table(outbox),
  };
  const dependencies = {
    db: {
      $transaction: vi.fn(async (callback: (transaction: typeof tx) => Promise<unknown>) => callback(tx)),
    },
    now: NOW,
    createId: (parts: readonly string[]) => createHash("md5").update(parts.join("\0")).digest("hex"),
  } as unknown as LocalGatewayDependencies;

  return { ...state, tx, dependencies };
}

function matches(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  const matchesOr = !Array.isArray(where.OR)
    || where.OR.some((entry) => matches(row, entry as Record<string, unknown>));
  return matchesOr && Object.entries(where).every(([key, expected]) => {
    if (key === "OR") return true;
    if (key === "NOT") return !matches(row, expected as Record<string, unknown>);
    const actual = row[key];
    if (expected && typeof expected === "object" && !(expected instanceof Date)) {
      const condition = expected as Record<string, unknown>;
      if ("not" in condition && condition.not === null) return actual !== null && actual !== undefined;
      const nested = Object.keys(condition).length > 0
        && Object.keys(condition).every((part) => ["gatewayId", "sequence", "idempotencyKey", "haGroupId", "slotDigest", "taskDigest", "projectDigest", "name"].includes(part));
      if (nested) return matches(row, condition);
      if ("equals" in condition) return actual === condition.equals;
      if ("gt" in condition) return actual instanceof Date && actual > (condition.gt as Date);
      if ("lte" in condition) return actual instanceof Date && actual <= (condition.lte as Date);
      if ("in" in condition) return Array.isArray(condition.in) && condition.in.includes(actual);
      if ("not" in condition) return actual !== condition.not;
    }
    return actual === expected;
  });
}

function flattenWhere(where: Record<string, unknown>): Record<string, unknown> {
  const nested = Object.entries(where).filter(([, value]) => (
    value
    && typeof value === "object"
    && !(value instanceof Date)
    && Object.keys(value).length > 0
    && Object.keys(value).every((part) => ["gatewayId", "sequence", "idempotencyKey", "haGroupId", "slotDigest", "taskDigest", "projectDigest", "name"].includes(part))
  ));
  return {
    ...where,
    ...(nested.length === 1 ? nested[0]![1] as Record<string, unknown> : {}),
  };
}

function applyUpdate(
  row: Record<string, unknown>,
  update: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(update).map(([key, value]) => {
    if (value && typeof value === "object" && "increment" in value) {
      return [key, Number(row[key] ?? 0) + Number((value as { increment: number }).increment)];
    }
    return [key, value];
  }));
}

function registration() {
  return {
    bindingToken: BINDING_TOKEN,
    installationId: "gateway-installation-a",
    companyId: COMPANY_A,
    haGroupId: GROUP_A,
    publicKey: "fixture-public-key-is-not-a-secret",
    fingerprint: `sha256:${"1".repeat(64)}`,
    endpoint: "https://gateway-a.internal",
    role: "leader" as const,
    epoch: 1,
    endpointHints: ["https://gateway-a.internal"],
  };
}

async function registerFixture(state: ReturnType<typeof fixture>) {
  const result = await registerGateway(registration(), state.dependencies);
  if ("nodeId" in result) state.nodeId = result.nodeId;
  return result;
}

function gatewayEvent(state: ReturnType<typeof fixture>, overrides: Record<string, unknown> = {}) {
  return {
    id: EVENT_A,
    companyId: COMPANY_A,
    gatewayId: state.nodeId,
    sequence: 1,
    idempotencyKey: "event-1",
    type: "task.blocked",
    taskId: "task_1",
    occurredAt: NOW.toISOString(),
    payload: {
      slotId: SLOT_A,
      workerHealth: "degraded",
      workerLifecycle: "blocked",
      blockReason: "budget_exhausted",
    },
    ...overrides,
  };
}

function readyIntent() {
  return {
    taskId: "task_1",
    projectId: "project_1",
    projectSlug: "humanthread",
    loopRunId: "loop_run_1",
    haGroupId: GROUP_A,
    budgetVersion: 1,
    modelRouteRef: "route-1",
    modelPolicy: { provider: "fixture-provider", model: "fixture-model", fallback: "compatible_channel_only" },
    workflowVersionRef: "workflow-1",
    pluginVersionRefs: [],
    credentialRequirements: [],
    taskShortId: "HT100001",
    priority: 10,
    idempotencyKey: "intent-1",
  };
}

function intentRow(intent: ReturnType<typeof readyIntent>) {
  return {
    id: INTENT_A,
    companyDigest: companyDigest(COMPANY_A),
    haGroupId: GROUP_A,
    taskDigest: digest(["gateway-task", "task_1"].join("\0")),
    projectDigest: digest(["gateway-project", "project_1"].join("\0")),
    status: "ready",
    priority: 10,
    intentSnapshot: intent,
    availableAt: new Date(NOW.getTime() - 1_000),
    claimedAt: null,
    claimedGatewayId: null,
    completedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

const LOOP_GRAPH = {
  schemaVersion: 1,
  inputSchema: {},
  outputSchema: {},
  limits: { maxStages: 8, maxRepeatCount: 3 },
  nodes: [
    { key: "start", label: "开始", type: "start" },
    {
      key: "implement",
      label: "实现开发",
      type: "agent_action",
      executionTarget: "local",
      promptTemplate: "实现这个任务",
      requiredCapabilities: ["gpu"],
    },
    { key: "end", label: "结束", type: "end" },
  ],
  edges: [
    { id: "edge_start_implement", source: "start", target: "implement", kind: "normal", outcome: "success" },
    { id: "edge_implement_end", source: "implement", target: "end", kind: "normal", outcome: "success" },
  ],
};

function seedExecutionAssignment(state: ReturnType<typeof fixture>) {
  state.tasks.set("task_1", {
    ...state.tasks.get("task_1"),
    title: "实现网关执行",
    description: "执行网关下发",
    contentMarkdown: "把网关执行跑起来",
    taskBranch: "task/task-1",
    taskNumber: 1,
    shortId: "HT100001",
    createdAt: NOW,
  });
  state.loopVersions.set("loop_version_1", { id: "loop_version_1", graph: LOOP_GRAPH });
  state.loopRuns.set("loop_run_1", {
    id: "loop_run_1",
    projectId: "project_1",
    taskId: "task_1",
    status: "running",
    loopVersionId: "loop_version_1",
    bindingSnapshot: {
      workerExecution: {
        workerRepositoryUrl: "https://gitlab.internal/openclaw/humanthread.git",
        workerBranchPolicy: { allowedBranches: ["task/*"] },
        workerStageConfigurations: {
          implement: { siteId: "site-1", model: "fixture-model", reasoningEffort: "high" },
        },
      },
    },
    executionSnapshot: { target: { type: "execution_gateway" } },
    grantSnapshot: { automationGrantIds: [], grants: [] },
  });
  state.loopNodeRuns.set("loop_node_run_1", {
    id: "loop_node_run_1",
    loopRunId: "loop_run_1",
    nodeKey: "implement",
    status: "running",
    inputSnapshot: { goal: "deliver" },
    createdAt: NOW,
  });
  state.loopNodeAttempts.set("loop_node_attempt_1", {
    id: "loop_node_attempt_1",
    loopNodeRunId: "loop_node_run_1",
    attempt: 1,
    status: "running",
    agentRunId: "agent_run_1",
  });
  state.agentRuns.set("agent_run_1", {
    id: "agent_run_1",
    loopRunId: "loop_run_1",
    loopNodeRunId: "loop_node_run_1",
    attempt: 1,
    status: "running",
    leaseGeneration: 2,
    lastEventSequence: 7,
  });
}

describe("local gateway platform projections", () => {
  it("selects only a fresh public node from the requested company gateway group", async () => {
    const state = fixture();
    const issued = await createGatewayBinding({
      companyId: COMPANY_A,
      displayName: "上海主网关",
      roleHint: "leader",
      now: NOW,
      expiresAt: new Date(NOW.getTime() + 30 * 60_000),
    }, state.dependencies);
    const registered = await registerGateway({
      ...registration(),
      bindingToken: issued.bindingToken,
      haGroupId: issued.group.id,
      endpoint: "https://internal.example.com",
    }, state.dependencies);
    if (!("nodeId" in registered)) throw new Error("fixture registration failed");

    await expect(readGatewayManagementLaunchTarget({
      companyId: COMPANY_A,
      gatewayGroupId: issued.group.id,
      now: new Date(NOW.getTime() + 30_000),
    }, state.dependencies)).resolves.toMatchObject({
      gatewayGroupId: issued.group.id,
      companyId: COMPANY_A,
      endpoint: "https://internal.example.com",
      node: { id: registered.nodeId, role: "leader" },
    });

    await expect(readGatewayManagementLaunchTarget({
      companyId: COMPANY_B,
      gatewayGroupId: issued.group.id,
      now: new Date(NOW.getTime() + 30_000),
    }, state.dependencies)).resolves.toBeNull();

    await expect(readGatewayManagementLaunchTarget({
      companyId: COMPANY_A,
      gatewayGroupId: issued.group.id,
      now: new Date(NOW.getTime() + 91_000),
    }, state.dependencies)).resolves.toBeNull();
  });

  it("reports a node offline when its last heartbeat exceeds the liveness window", async () => {
    const state = fixture();
    const issued = await createGatewayBinding({
      companyId: COMPANY_A,
      displayName: "上海主网关",
      roleHint: "leader",
      now: NOW,
      expiresAt: new Date(NOW.getTime() + 30 * 60_000),
    }, state.dependencies);
    await registerGateway({
      ...registration(),
      bindingToken: issued.bindingToken,
      haGroupId: issued.group.id,
    }, state.dependencies);

    state.dependencies.now = new Date(NOW.getTime() + 91_000);
    const visible = await listGatewayGroups({ companyId: COMPANY_A }, state.dependencies);
    const nodeId = visible.find((group) => group.id === issued.group.id)?.nodes[0]?.id ?? "";

    expect(visible).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: issued.group.id,
        status: "degraded",
        nodes: [expect.objectContaining({
          status: "offline",
          lastSeenAt: NOW.toISOString(),
        })],
      }),
    ]));
    expect(state.nodes.get(nodeId)).toMatchObject({ status: "online" });
  });

  it("keeps stale-node reads read-only so concurrent gateway screens do not write-lock each other", async () => {
    const state = fixture();
    const issued = await createGatewayBinding({
      companyId: COMPANY_A,
      displayName: "上海主网关",
      roleHint: "leader",
      now: NOW,
      expiresAt: new Date(NOW.getTime() + 30 * 60_000),
    }, state.dependencies);
    await registerGateway({
      ...registration(),
      bindingToken: issued.bindingToken,
      haGroupId: issued.group.id,
    }, state.dependencies);
    const node = [...state.nodes.values()][0]!;
    state.dependencies.now = new Date(NOW.getTime() + 91_000);

    const visible = await listGatewayGroups({ companyId: COMPANY_A }, state.dependencies);

    expect(visible).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: issued.group.id,
        status: "degraded",
        nodes: [expect.objectContaining({ status: "offline" })],
      }),
    ]));
    expect(state.tx.gatewayNode.updateMany).not.toHaveBeenCalled();
    expect(node.status).toBe("online");
  });

  it("accepts the PEM public key generated by the local gateway identity", async () => {
    const state = fixture();
    const publicKey = generateKeyPairSync("ed25519").publicKey
      .export({ format: "pem", type: "spki" })
      .toString();

    await expect(registerGateway({
      ...registration(),
      publicKey,
    }, state.dependencies)).resolves.toMatchObject({
      nodeId: expect.stringMatching(/^[a-f0-9]{32}$/u),
      haGroupId: GROUP_A,
    });
  });

  it("creates the gateway node before linking a consumed binding token", async () => {
    const state = fixture();
    const updateMany = state.tx.gatewayBindingToken.updateMany;
    updateMany.mockImplementationOnce(async ({ where, data }) => {
      const consumedNodeId = data.consumedNodeId;
      if (typeof consumedNodeId === "string" && !state.nodes.has(consumedNodeId)) {
        throw Object.assign(new Error("Foreign key constraint violated"), { code: "P2003" });
      }
      return await updateMany({ where, data });
    });

    await expect(registerFixture(state)).resolves.toMatchObject({
      nodeId: expect.stringMatching(/^[a-f0-9]{32}$/u),
      haGroupId: GROUP_A,
      registeredAt: NOW.toISOString(),
    });
    expect(state.tokens.get(createHash("sha256").update(BINDING_TOKEN).digest("hex"))).toMatchObject({
      consumedAt: NOW,
      consumedNodeId: expect.stringMatching(/^[a-f0-9]{32}$/u),
    });
    expect(JSON.stringify([...state.tokens.values(), ...state.nodes.values()])).not.toContain(BINDING_TOKEN);

    await expect(registerFixture(state)).resolves.toMatchObject({ code: "binding_token_consumed" });
  });

  it("rejects a registration role that differs from the binding role", async () => {
    const state = fixture();

    await expect(registerGateway({
      ...registration(),
      role: "standby",
    }, state.dependencies)).resolves.toEqual({ code: "binding_token_invalid" });
    expect(state.tokens.get(createHash("sha256").update(BINDING_TOKEN).digest("hex"))).toMatchObject({
      consumedAt: null,
      consumedNodeId: null,
    });
    expect(state.nodes).toHaveLength(0);
  });

  it("rejects a binding token issued for another company", async () => {
    const state = fixture();
    const foreign = await createGatewayBinding({
      companyId: COMPANY_B,
      displayName: "其他公司网关",
      roleHint: "leader",
      now: NOW,
      expiresAt: new Date(NOW.getTime() + 30 * 60_000),
    }, state.dependencies);

    await expect(registerGateway({
      ...registration(),
      bindingToken: foreign.bindingToken,
      companyId: COMPANY_A,
      haGroupId: foreign.group.id,
    }, state.dependencies)).resolves.toEqual({ code: "binding_token_invalid" });
    expect(state.nodes).toHaveLength(0);
    expect(tokenRow(state, foreign.bindingToken)).toMatchObject({
      consumedAt: null,
      consumedNodeId: null,
    });
  });

  it("rejects a binding token issued for another HA group", async () => {
    const state = fixture();
    const issued = await createGatewayBinding({
      companyId: COMPANY_A,
      displayName: "上海主网关",
      roleHint: "leader",
      now: NOW,
      expiresAt: new Date(NOW.getTime() + 30 * 60_000),
    }, state.dependencies);
    const other = await createGatewayBinding({
      companyId: COMPANY_A,
      displayName: "灾备网关",
      roleHint: "leader",
      now: NOW,
      expiresAt: new Date(NOW.getTime() + 30 * 60_000),
    }, state.dependencies);

    await expect(registerGateway({
      ...registration(),
      bindingToken: issued.bindingToken,
      haGroupId: other.group.id,
    }, state.dependencies)).resolves.toEqual({ code: "binding_token_invalid" });
    expect(state.nodes).toHaveLength(0);
    expect(tokenRow(state, issued.bindingToken)).toMatchObject({
      consumedAt: null,
    });
  });

  it("rejects an expired binding token without creating a node", async () => {
    const state = fixture();
    state.dependencies.now = new Date("2026-10-28T12:31:00.000Z");

    await expect(registerFixture(state)).resolves.toEqual({ code: "binding_token_expired" });
    expect(state.nodes).toHaveLength(0);
    expect(state.tokens.get(createHash("sha256").update(BINDING_TOKEN).digest("hex"))).toMatchObject({
      consumedAt: null,
      consumedNodeId: null,
    });
  });

  it("rejects a replay that reuses an installation identity with a fresh token", async () => {
    const state = fixture();
    const first = await createGatewayBinding({
      companyId: COMPANY_A,
      displayName: "上海主网关",
      roleHint: "leader",
      now: NOW,
      expiresAt: new Date(NOW.getTime() + 30 * 60_000),
    }, state.dependencies);
    const registered = await registerGateway({
      ...registration(),
      bindingToken: first.bindingToken,
      haGroupId: first.group.id,
    }, state.dependencies);
    expect(registered).toMatchObject({ nodeId: expect.stringMatching(/^[a-f0-9]{32}$/u) });

    const second = await createGatewayBinding({
      companyId: COMPANY_A,
      displayName: "上海主网关",
      roleHint: "leader",
      now: NOW,
      expiresAt: new Date(NOW.getTime() + 30 * 60_000),
    }, state.dependencies);
    await expect(registerGateway({
      ...registration(),
      bindingToken: second.bindingToken,
      haGroupId: second.group.id,
    }, state.dependencies)).resolves.toEqual({ code: "binding_token_invalid" });
    // 安装身份去重后新 token 不被消费，仍可被运维换发使用或等待过期。
    expect(tokenRow(state, second.bindingToken)).toMatchObject({
      consumedAt: null,
      consumedNodeId: null,
    });
    expect(state.nodes).toHaveLength(1);
  });

  it("rejects a consumed token after its node was revoked", async () => {
    const state = fixture();
    const registered = await registerFixture(state);
    expect(registered).toMatchObject({ nodeId: expect.stringMatching(/^[a-f0-9]{32}$/u) });
    const nodeId = "nodeId" in registered ? registered.nodeId : "";
    await revokeGatewayNode({
      companyId: COMPANY_A,
      gatewayGroupId: GROUP_A,
      nodeId,
      now: NOW,
    }, state.dependencies);

    await expect(registerFixture(state)).resolves.toEqual({ code: "binding_token_consumed" });
    expect(state.nodes.get(nodeId)).toMatchObject({ status: "revoked" });
  });

  it("issues a one-time binding token while persisting only its hash", async () => {
    const state = fixture();

    const issued = await createGatewayBinding({
      companyId: COMPANY_A,
      displayName: "上海主网关",
      roleHint: "leader",
      now: NOW,
      expiresAt: new Date(NOW.getTime() + 30 * 60_000),
    }, state.dependencies);

    expect(issued).toMatchObject({
      group: {
        displayName: "上海主网关",
        status: "standby",
      },
      binding: {
        roleHint: "leader",
        expiresAt: "2026-10-28T12:30:00.000Z",
      },
    });
    expect(issued.bindingToken).toMatch(/^htgw_[A-Za-z0-9_-]{43}$/u);
    expect([...state.tokens.values()]).toEqual(expect.arrayContaining([
      expect.objectContaining({
        companyDigest: companyDigest(COMPANY_A),
        haGroupId: issued.group.id,
        tokenHash: createHash("sha256").update(issued.bindingToken).digest("hex"),
      }),
    ]));
    expect(JSON.stringify([...state.groups.values(), ...state.tokens.values()])).not.toContain(issued.bindingToken);
  });

  it("keeps the existing HA group name when issuing another role binding", async () => {
    const state = fixture();
    await createGatewayBinding({
      companyId: COMPANY_A,
      displayName: "上海主网关",
      roleHint: "leader",
      now: NOW,
      expiresAt: new Date(NOW.getTime() + 30 * 60_000),
    }, state.dependencies);

    const standby = await createGatewayBinding({
      companyId: COMPANY_A,
      displayName: "上海主网关",
      roleHint: "standby",
      now: NOW,
      expiresAt: new Date(NOW.getTime() + 30 * 60_000),
    }, state.dependencies);

    expect(standby.group.displayName).toBe("上海主网关");
    expect(standby.group.status).toBe("standby");
    expect(standby.binding.roleHint).toBe("standby");
  });

  it("reactivates an archived gateway when the same display name is issued again", async () => {
    const state = fixture();
    const archived = await createGatewayBinding({
      companyId: COMPANY_A,
      displayName: "主网关组",
      roleHint: "leader",
      now: NOW,
      expiresAt: new Date(NOW.getTime() + 30 * 60_000),
    }, state.dependencies);
    state.intents.set(INTENT_A, {
      ...intentRow(readyIntent()),
      haGroupId: archived.group.id,
      status: "completed",
      completedAt: NOW,
    });

    await expect(deleteGatewayGroup({
      companyId: COMPANY_A,
      gatewayGroupId: archived.group.id,
      confirmation: "主网关组",
      now: NOW,
    }, state.dependencies)).resolves.toEqual({
      deleted: true,
      disposition: "archived",
      gatewayGroupId: archived.group.id,
    });
    expect(state.groups.get(archived.group.id)).toMatchObject({ status: "archived" });

    const recreated = await createGatewayBinding({
      companyId: COMPANY_A,
      displayName: "主网关组",
      roleHint: "leader",
      now: new Date(NOW.getTime() + 1_000),
      expiresAt: new Date(NOW.getTime() + 30 * 60_000),
    }, state.dependencies);

    expect(recreated.group).toMatchObject({ id: archived.group.id, status: "standby" });
    expect(state.groups.get(archived.group.id)).toMatchObject({ status: "standby" });
    expect(Number(state.groups.get(archived.group.id)?.configVersion)).toBeGreaterThan(2);
  });

  it("renames a company gateway and rejects a name used by another group", async () => {
    const state = fixture();

    await expect(renameGatewayGroup({
      companyId: COMPANY_A,
      gatewayGroupId: GROUP_A,
      displayName: "上海生产网关",
      now: NOW,
    }, state.dependencies)).resolves.toMatchObject({
      id: GROUP_A,
      displayName: "上海生产网关",
      configVersion: 2,
    });
    expect(state.groups.get(GROUP_A)).toMatchObject({
      displayName: "上海生产网关",
      configVersion: 2,
    });
    await expect(renameGatewayGroup({
      companyId: COMPANY_B,
      gatewayGroupId: GROUP_A,
      displayName: "不应成功",
      now: NOW,
    }, state.dependencies)).resolves.toEqual({ code: "gateway_not_found" });

    const second = await createGatewayBinding({
      companyId: COMPANY_A,
      displayName: "北京备用网关",
      roleHint: "leader",
      now: NOW,
      expiresAt: new Date(NOW.getTime() + 30 * 60_000),
    }, state.dependencies);
    await expect(renameGatewayGroup({
      companyId: COMPANY_A,
      gatewayGroupId: second.group.id,
      displayName: "上海生产网关",
      now: NOW,
    }, state.dependencies)).resolves.toEqual({ code: "gateway_group_name_conflict" });
  });

  it("reissues a one-time binding for an existing gateway and invalidates older unused commands", async () => {
    const state = fixture();
    const first = await createGatewayBinding({
      companyId: COMPANY_A,
      displayName: "上海生产网关",
      roleHint: "leader",
      now: NOW,
      expiresAt: new Date(NOW.getTime() + 30 * 60_000),
    }, state.dependencies);

    const reissued = await reissueGatewayBinding({
      companyId: COMPANY_A,
      gatewayGroupId: first.group.id,
      roleHint: "standby",
      now: new Date(NOW.getTime() + 60_000),
      expiresAt: new Date(NOW.getTime() + 31 * 60_000),
    }, state.dependencies);

    expect(reissued).toMatchObject({
      group: { id: first.group.id, displayName: "上海生产网关" },
      binding: { roleHint: "standby" },
    });
    expect("bindingToken" in reissued ? reissued.bindingToken : "").toMatch(/^htgw_/u);
    const issuedHashes = [...state.tokens.values()].filter((token) => token.haGroupId === first.group.id);
    expect(issuedHashes).toHaveLength(2);
    expect(issuedHashes.filter((token) => token.consumedAt === null)).toHaveLength(1);
    await expect(reissueGatewayBinding({
      companyId: COMPANY_B,
      gatewayGroupId: first.group.id,
      roleHint: "leader",
      now: NOW,
      expiresAt: new Date(NOW.getTime() + 30 * 60_000),
    }, state.dependencies)).resolves.toEqual({ code: "gateway_not_found" });
  });

  it("revokes a registered node and invalidates future signed requests", async () => {
    const state = fixture();
    const registered = await registerFixture(state);
    const nodeId = "nodeId" in registered ? registered.nodeId : "";

    await expect(revokeGatewayNode({
      companyId: COMPANY_A,
      gatewayGroupId: GROUP_A,
      nodeId,
      now: NOW,
    }, state.dependencies)).resolves.toMatchObject({ nodeId, status: "revoked" });
    expect(state.nodes.get(nodeId)).toMatchObject({ status: "revoked", revokedAt: NOW });
    await expect(recordGatewayHeartbeat({
      gatewayId: nodeId,
      companyId: COMPANY_A,
      status: "online",
      epoch: 2,
      observedAt: NOW.toISOString(),
    }, state.dependencies)).resolves.toEqual({ code: "gateway_sequence_conflict" });
    await expect(revokeGatewayNode({
      companyId: COMPANY_B,
      gatewayGroupId: GROUP_A,
      nodeId,
      now: NOW,
    }, state.dependencies)).resolves.toEqual({ code: "gateway_not_found" });
  });

  it("deletes an unused test gateway and all of its non-business lifecycle rows", async () => {
    const state = fixture();
    const registered = await registerFixture(state);
    state.eventInboxes.set(EVENT_A, {
      id: EVENT_A,
      companyDigest: companyDigest(COMPANY_A),
      gatewayId: state.nodeId,
      haGroupId: GROUP_A,
      taskDigest: null,
      eventType: "gateway.heartbeat",
    });
    state.outbox.set("9".repeat(32), {
      id: "9".repeat(32),
      eventInboxId: EVENT_A,
      haGroupId: GROUP_A,
      companyDigest: companyDigest(COMPANY_A),
      topic: "gateway.event.applied",
      idempotencyKey: "fixture-event",
    });
    state.bindings.set("8".repeat(32), {
      id: "8".repeat(32),
      companyDigest: companyDigest(COMPANY_A),
      haGroupId: GROUP_A,
    });

    await expect(deleteGatewayGroup({
      companyId: COMPANY_A,
      gatewayGroupId: GROUP_A,
      confirmation: "主网关组",
      now: NOW,
    }, state.dependencies)).resolves.toEqual({
      deleted: true,
      disposition: "purged",
      gatewayGroupId: GROUP_A,
    });
    expect(registered).toMatchObject({ nodeId: state.nodeId });
    expect(state.groups.has(GROUP_A)).toBe(false);
    expect([...state.tokens.values()].some((row) => row.haGroupId === GROUP_A)).toBe(false);
    expect(state.nodes.has(state.nodeId)).toBe(false);
    expect(state.eventInboxes.has(EVENT_A)).toBe(false);
    expect(state.outbox.has("9".repeat(32))).toBe(false);
    expect(state.bindings.has("8".repeat(32))).toBe(false);
  });

  it("protects active tasks and archives task history when deleting a gateway", async () => {
    const state = fixture();
    const registered = await registerFixture(state);
    const nodeId = "nodeId" in registered ? registered.nodeId : "";
    state.intents.set(INTENT_A, {
      ...intentRow(readyIntent()),
      status: "dispatched",
      claimedAt: NOW,
    });

    await expect(deleteGatewayGroup({
      companyId: COMPANY_A,
      gatewayGroupId: GROUP_A,
      confirmation: "主网关组",
      now: NOW,
    }, state.dependencies)).resolves.toEqual({ code: "gateway_group_has_active_tasks" });
    expect(state.groups.has(GROUP_A)).toBe(true);

    state.intents.set(INTENT_A, {
      ...intentRow(readyIntent()),
      status: "completed",
      completedAt: NOW,
    });
    await expect(deleteGatewayGroup({
      companyId: COMPANY_A,
      gatewayGroupId: GROUP_A,
      confirmation: "主网关组",
      now: NOW,
    }, state.dependencies)).resolves.toEqual({
      deleted: true,
      disposition: "archived",
      gatewayGroupId: GROUP_A,
    });
    expect(state.groups.get(GROUP_A)).toMatchObject({ status: "archived" });
    expect(state.intents.get(INTENT_A)).toMatchObject({ status: "completed" });
    expect(state.nodes.get(nodeId)).toMatchObject({ status: "revoked" });
    await expect(listGatewayGroups({ companyId: COMPANY_A }, state.dependencies)).resolves.toEqual([]);
  });

  it("removes request nonces before purging an otherwise unused test gateway", async () => {
    const state = fixture();
    const registered = await registerFixture(state);
    const nodeId = "nodeId" in registered ? registered.nodeId : "";
    state.requestNonces.set("7".repeat(32), {
      id: "7".repeat(32),
      gatewayId: nodeId,
      nonceHash: "8".repeat(64),
      expiresAt: new Date(NOW.getTime() + 60_000),
      createdAt: NOW,
    });

    await expect(deleteGatewayGroup({
      companyId: COMPANY_A,
      gatewayGroupId: GROUP_A,
      confirmation: "主网关组",
      now: NOW,
    }, state.dependencies)).resolves.toEqual({
      deleted: true,
      disposition: "purged",
      gatewayGroupId: GROUP_A,
    });
    expect(state.requestNonces.has("7".repeat(32))).toBe(false);
  });

  it("requires the exact gateway name and company ownership before deletion", async () => {
    const state = fixture();

    await expect(deleteGatewayGroup({
      companyId: COMPANY_A,
      gatewayGroupId: GROUP_A,
      confirmation: "主网关",
      now: NOW,
    }, state.dependencies)).resolves.toEqual({ code: "gateway_confirmation_mismatch" });
    await expect(deleteGatewayGroup({
      companyId: COMPANY_B,
      gatewayGroupId: GROUP_A,
      confirmation: "主网关组",
      now: NOW,
    }, state.dependencies)).resolves.toEqual({ code: "gateway_not_found" });
    expect(state.groups.has(GROUP_A)).toBe(true);
  });

  it("invalidates previous unused bindings when a group issues a newer token", async () => {
    const state = fixture();
    const first = await createGatewayBinding({
      companyId: COMPANY_A,
      displayName: "上海主网关",
      roleHint: "leader",
      now: NOW,
      expiresAt: new Date(NOW.getTime() + 30 * 60_000),
    }, state.dependencies);
    const second = await createGatewayBinding({
      companyId: COMPANY_A,
      displayName: "上海主网关",
      roleHint: "leader",
      now: new Date(NOW.getTime() + 1_000),
      expiresAt: new Date(NOW.getTime() + 30 * 60_000),
    }, state.dependencies);

    expect(first.bindingToken).not.toBe(second.bindingToken);
    const firstToken = [...state.tokens.values()].find((token) => token.id === first.binding.id);
    expect(state.tx.gatewayBindingToken.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        haGroupId: first.group.id,
        consumedAt: null,
        consumedNodeId: null,
      }),
    }));
    expect(firstToken?.consumedAt).toEqual(new Date(NOW.getTime() + 1_000));
    expect(firstToken?.consumedNodeId).toBeNull();
    await expect(registerGateway({
      ...registration(),
      bindingToken: first.bindingToken,
      haGroupId: first.group.id,
    }, {
      ...state.dependencies,
      now: new Date(NOW.getTime() + 2_000),
    })).resolves.toEqual({ code: "binding_token_invalid" });
  });

  it("lists only gateway groups and public node state owned by the requested company", async () => {
    const state = fixture();
    const issued = await createGatewayBinding({
      companyId: COMPANY_A,
      displayName: "上海主网关",
      roleHint: "leader",
      now: NOW,
      expiresAt: new Date(NOW.getTime() + 30 * 60_000),
    }, state.dependencies);
    await registerGateway({
      ...registration(),
      bindingToken: issued.bindingToken,
      haGroupId: issued.group.id,
    }, state.dependencies);

    const visible = await listGatewayGroups({ companyId: COMPANY_A }, state.dependencies);
    const hidden = await listGatewayGroups({ companyId: COMPANY_B }, state.dependencies);

    expect(visible).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: issued.group.id,
        displayName: "上海主网关",
        status: "ready",
        nodes: [expect.objectContaining({
          id: expect.stringMatching(/^[a-f0-9]{32}$/u),
          role: "leader",
          status: "online",
          fingerprint: `sha256:${"1".repeat(64)}`,
        })],
      }),
    ]));
    expect(visible.flatMap((group) => group.nodes).every((node) => !("publicKey" in node))).toBe(true);
    expect(hidden.map((group) => group.id)).not.toContain(issued.group.id);
  });

  it("applies a replayed event once and rejects a company mismatch", async () => {
    const state = fixture();
    await registerFixture(state);

    await expect(applyGatewayEventOnce(gatewayEvent(state), state.dependencies)).resolves.toEqual({
      applied: true,
      duplicate: false,
    });
    const firstProjection = structuredClone([...state.workers.values()][0]);
    await expect(applyGatewayEventOnce(gatewayEvent(state), state.dependencies)).resolves.toEqual({
      applied: false,
      duplicate: true,
    });

    expect([...state.workers.values()]).toEqual([firstProjection]);
    expect(state.eventInboxes).toHaveLength(1);
    expect(state.outbox).toHaveLength(1);
    await expect(applyGatewayEventOnce(gatewayEvent(state, {
      id: "2".repeat(32),
      idempotencyKey: "event-2",
      sequence: 2,
      companyId: COMPANY_B,
    }), state.dependencies)).resolves.toMatchObject({ code: "gateway_company_mismatch" });
    await expect(applyGatewayEventOnce(gatewayEvent(state, {
      id: "5".repeat(32),
      idempotencyKey: "event-unknown",
      sequence: 3,
      gatewayId: "6".repeat(32),
    }), state.dependencies)).resolves.toMatchObject({ code: "gateway_not_found" });
  });

  it("projects a gateway execution event onto the matching platform task", async () => {
    const state = fixture();
    await registerFixture(state);

    await expect(applyGatewayEventOnce(gatewayEvent(state, {
      type: "task.started",
      payload: {
        projectId: "project_1",
        executionState: "running",
        slotId: SLOT_A,
        workerHealth: "online",
        workerLifecycle: "running",
        occurredAt: NOW.toISOString(),
      },
    }), state.dependencies)).resolves.toEqual({ applied: true, duplicate: false });

    expect(state.tasks.get("task_1")).toMatchObject({
      status: "active",
      statusCategory: "in_progress",
      startedAt: NOW,
    });
  });

  it("does not update a task when the event project does not match", async () => {
    const state = fixture();
    await registerFixture(state);

    await expect(applyGatewayEventOnce(gatewayEvent(state, {
      type: "task.started",
      payload: {
        projectId: "project-other",
        executionState: "running",
        slotId: SLOT_A,
        workerHealth: "online",
        workerLifecycle: "running",
      },
    }), state.dependencies)).resolves.toEqual({
      applied: false,
      duplicate: false,
      code: "gateway_company_mismatch",
    });
    expect(state.tasks.get("task_1")).toMatchObject({ status: "pending", statusCategory: "todo" });
    expect(state.eventInboxes).toHaveLength(0);
    expect(state.workers).toHaveLength(0);
    expect(state.outbox).toHaveLength(0);
  });

  it.each([
    ["preparing", "active", "in_progress"],
    ["running", "active", "in_progress"],
    ["blocked", "blocked", "blocked"],
    ["awaiting_approval", "blocked", "blocked"],
    ["resuming", "active", "in_progress"],
    ["cleanup_pending", "verifying", "in_progress"],
    ["succeeded", "completed", "completed"],
    ["failed", "interrupted", "in_progress"],
    ["cancelled", "cancelled", "cancelled"],
    ["released", "completed", "completed"],
  ])("projects execution state %s onto the platform task", async (executionState, status, statusCategory) => {
    const state = fixture();
    await registerFixture(state);

    await applyGatewayEventOnce(gatewayEvent(state, {
      type: "task.updated",
      idempotencyKey: `event-${executionState}`,
      sequence: 2,
      payload: {
        projectId: "project_1",
        executionState,
        slotId: SLOT_A,
        workerHealth: "online",
        workerLifecycle: executionState,
        occurredAt: NOW.toISOString(),
      },
    }), state.dependencies);

    expect(state.tasks.get("task_1")).toMatchObject({ status, statusCategory });
  });

  it("treats an event unique-key race as a duplicate without projecting it again", async () => {
    const state = fixture();
    await registerFixture(state);
    const event = gatewayEvent(state);
    const inbox = state.tx.gatewayEventInbox;
    inbox.findUnique.mockResolvedValueOnce(null);
    inbox.findFirst.mockResolvedValueOnce(null);
    inbox.create.mockRejectedValueOnce(Object.assign(new Error("Unique constraint failed"), {
      code: "P2002",
      meta: { target: ["gatewayId", "sequence"] },
    }));

    await expect(applyGatewayEventOnce(event, state.dependencies)).resolves.toEqual({
      applied: false,
      duplicate: true,
    });
    expect(state.workers.size).toBe(0);
    expect(state.outbox.size).toBe(0);
  });

  it("does not hide a different unique-key failure as a duplicate event", async () => {
    const state = fixture();
    await registerFixture(state);
    const conflict = Object.assign(new Error("Unique constraint failed"), {
      code: "P2002",
      meta: { target: ["topic", "idempotencyKey"] },
    });
    state.tx.gatewayEventInbox.create.mockRejectedValueOnce(conflict);

    await expect(applyGatewayEventOnce(gatewayEvent(state), state.dependencies)).rejects.toBe(conflict);
  });

  it("keeps the same platform projection after a gateway reconnect flush", async () => {
    const state = fixture();
    await registerFixture(state);
    await applyGatewayEventOnce(gatewayEvent(state), state.dependencies);
    const before = structuredClone([...state.workers.values()][0]);
    const send = vi.fn().mockResolvedValue(undefined);

    await expect(flushPlatformOutbox(10, {
      ...state.dependencies,
      send,
    })).resolves.toEqual({ sent: 1, failed: 0 });
    await applyGatewayEventOnce(gatewayEvent(state), state.dependencies);
    await expect(flushPlatformOutbox(10, {
      ...state.dependencies,
      send,
    })).resolves.toEqual({ sent: 0, failed: 0 });

    expect([...state.workers.values()][0]).toEqual(before);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("claims an outbox event atomically so concurrent flushers do not send it twice", async () => {
    const state = fixture();
    await registerFixture(state);
    await applyGatewayEventOnce(gatewayEvent(state), state.dependencies);
    const send = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    const overrides = { ...state.dependencies, send };

    const results = await Promise.all([
      flushPlatformOutbox(10, overrides),
      flushPlatformOutbox(10, overrides),
    ]);

    expect(results.reduce((sum, result) => sum + result.sent, 0)).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("releases a failed outbox claim with retry delay instead of blocking redelivery", async () => {
    const state = fixture();
    await registerFixture(state);
    await applyGatewayEventOnce(gatewayEvent(state), state.dependencies);
    const send = vi.fn()
      .mockRejectedValueOnce(new Error("temporary transport failure"))
      .mockResolvedValueOnce(undefined);

    await expect(flushPlatformOutbox(10, { ...state.dependencies, send })).resolves.toEqual({ sent: 0, failed: 1 });
    const queued = [...state.outbox.values()][0]!;
    expect(queued).toMatchObject({ attempts: 1, claimToken: null, claimExpiresAt: null, publishedAt: null });
    expect(queued.availableAt).toEqual(new Date(NOW.getTime() + 2_000));

    await expect(flushPlatformOutbox(10, {
      ...state.dependencies,
      now: new Date(NOW.getTime() + 2_000),
      send,
    })).resolves.toEqual({ sent: 1, failed: 0 });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("does not publish outbox rows when no sender is configured", async () => {
    const state = fixture();
    await registerFixture(state);
    await applyGatewayEventOnce(gatewayEvent(state), state.dependencies);

    await expect(flushPlatformOutbox(10, state.dependencies)).resolves.toEqual({ sent: 0, failed: 1 });
    expect([...state.outbox.values()][0]).toMatchObject({
      attempts: 1,
      publishedAt: null,
      lastError: "gateway_outbox_sender_not_configured",
    });
  });

  it("stores only a stable error category when outbox delivery fails", async () => {
    const state = fixture();
    await registerFixture(state);
    await applyGatewayEventOnce(gatewayEvent(state), state.dependencies);
    const send = vi.fn().mockRejectedValueOnce(
      new Error("connect ECONNREFUSED database.internal:3306 for account private-user"),
    );

    await expect(flushPlatformOutbox(10, { ...state.dependencies, send })).resolves.toEqual({
      sent: 0,
      failed: 1,
    });
    expect([...state.outbox.values()][0]).toMatchObject({
      lastError: "gateway_outbox_delivery_failed",
    });
    expect(JSON.stringify([...state.outbox.values()])).not.toMatch(/database\.internal|private-user|ECONNREFUSED/u);
  });

  it("returns only task intents for the authenticated company and target HA group", async () => {
    const state = fixture();
    const registered = await registerFixture(state);
    const nodeId = "nodeId" in registered ? registered.nodeId : "";
    const intent = {
      taskId: "task_1",
      projectId: "project_1",
      projectSlug: "humanthread",
      loopRunId: "loop_run_1",
      haGroupId: GROUP_A,
      budgetVersion: 1,
      modelRouteRef: "route-1",
      modelPolicy: { provider: "fixture-provider", model: "fixture-model", fallback: "compatible_channel_only" },
      workflowVersionRef: "workflow-1",
      pluginVersionRefs: [],
      credentialRequirements: [],
      taskShortId: "HT100001",
      priority: 10,
      idempotencyKey: "intent-1",
    };
    state.intents.set(INTENT_A, {
      id: INTENT_A,
      companyDigest: companyDigest(COMPANY_A),
      haGroupId: GROUP_A,
      taskDigest: digest("task_1"),
      projectDigest: digest("project_1"),
      status: "ready",
      priority: 10,
      intentSnapshot: intent,
    availableAt: new Date(NOW.getTime() - 1_000),
      createdAt: NOW,
      updatedAt: NOW,
    });
    state.intents.set("3".repeat(32), {
      ...state.intents.get(INTENT_A),
      id: "3".repeat(32),
      companyDigest: companyDigest(COMPANY_B),
      haGroupId: GROUP_B,
    });

    const result = await listGatewayTaskIntents({
      gatewayId: nodeId,
      companyId: COMPANY_A,
      now: NOW,
    }, state.dependencies);

    expect(result).toEqual([{ ...intent, budgetLimitMicroUsd: 0 }]);
    expect(JSON.stringify(result)).not.toMatch(/bootstrapToken|apiKey|environment|credentialValue|encryptedValue/u);
  });

  it("claims a ready intent once and keeps a repeated claim idempotent", async () => {
    const state = fixture();
    const registered = await registerFixture(state);
    const nodeId = "nodeId" in registered ? registered.nodeId : "";
    await bindGatewayProject({
      gatewayId: nodeId,
      companyId: COMPANY_A,
      projectId: "project_1",
      actorId: "user_1",
      now: NOW,
    }, state.dependencies);
    const intent = readyIntent();
    state.intents.set(INTENT_A, intentRow(intent));
    const expectedTaskDigest = digest("gateway-task\0task_1");
    expect(intentRow(intent).taskDigest).toBe(expectedTaskDigest);
    expect(digest("task_1")).not.toBe(expectedTaskDigest);

    const firstClaim = await claimGatewayTaskIntent({
      gatewayId: nodeId,
      companyId: COMPANY_A,
      taskId: "task_1",
      now: NOW,
    }, state.dependencies);
    if ("code" in firstClaim) throw new Error(`first claim ${firstClaim.code}`);
    expect(firstClaim).toMatchObject({
      taskId: "task_1",
      projectId: "project_1",
      projectSlug: "humanthread",
      loopRunId: "loop_run_1",
      status: "dispatched",
      claimedGatewayId: nodeId,
      credentialRequirements: [],
    });
    expect(firstClaim).not.toHaveProperty("credentialValue");
    expect(firstClaim).not.toHaveProperty("modelApiKey");
    await expect(claimGatewayTaskIntent({
      gatewayId: nodeId,
      companyId: COMPANY_A,
      taskId: "task_1",
      now: new Date(NOW.getTime() + 1_000),
    }, state.dependencies)).resolves.toMatchObject({ taskId: "task_1", status: "dispatched" });
    expect(state.intents.get(INTENT_A)?.claimedAt).toEqual(NOW);
  });

  it("publishes a gateway execution assignment only from real run, attempt and agent-run identities", async () => {
    const state = fixture();
    const registered = await registerFixture(state);
    const nodeId = "nodeId" in registered ? registered.nodeId : "";
    state.intents.set(INTENT_A, { ...intentRow(readyIntent()), status: "dispatched", claimedGatewayId: nodeId });
    seedExecutionAssignment(state);

    const assignment = await readGatewayExecutionAssignment({
      gatewayId: nodeId,
      companyId: COMPANY_A,
      taskId: "task_1",
    }, state.dependencies);
    if ("code" in assignment) throw new Error(`assignment ${assignment.code}`);

    expect(assignment).toMatchObject({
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
      credentialRequirements: [],
      modelPolicy: { provider: "fixture-provider", model: "fixture-model" },
      workflowVersionRef: "workflow-1",
      task: {
        id: "task_1",
        title: "实现网关执行",
        taskBranch: "task/task-1",
        shortId: "HT100001",
      },
      node: {
        key: "implement",
        label: "实现开发",
        promptTemplate: "实现这个任务",
        requiredCapabilities: ["gpu"],
      },
      inputSnapshot: { goal: "deliver" },
    });
    expect(assignment.bindingSnapshot).toMatchObject({
      workerExecution: { workerRepositoryUrl: "https://gitlab.internal/openclaw/humanthread.git" },
    });
    expect(JSON.stringify(assignment)).not.toMatch(/apiKey|privateKey|password|credentialValue|encryptedValue|token/u);
  });

  it("reports a pending gateway execution assignment instead of inventing an attempt", async () => {
    const state = fixture();
    const registered = await registerFixture(state);
    const nodeId = "nodeId" in registered ? registered.nodeId : "";
    state.intents.set(INTENT_A, { ...intentRow(readyIntent()), status: "dispatched", claimedGatewayId: nodeId });
    seedExecutionAssignment(state);
    state.loopNodeAttempts.clear();
    state.agentRuns.clear();

    await expect(readGatewayExecutionAssignment({
      gatewayId: nodeId,
      companyId: COMPANY_A,
      taskId: "task_1",
    }, state.dependencies)).resolves.toEqual({ code: "gateway_execution_assignment_pending" });
  });

  it("reports pending when the agent run does not belong to the running node attempt", async () => {
    const state = fixture();
    const registered = await registerFixture(state);
    const nodeId = "nodeId" in registered ? registered.nodeId : "";
    state.intents.set(INTENT_A, { ...intentRow(readyIntent()), status: "dispatched", claimedGatewayId: nodeId });
    seedExecutionAssignment(state);
    state.agentRuns.set("agent_run_1", {
      ...state.agentRuns.get("agent_run_1"),
      loopRunId: "loop_run_other",
    });

    await expect(readGatewayExecutionAssignment({
      gatewayId: nodeId,
      companyId: COMPANY_A,
      taskId: "task_1",
    }, state.dependencies)).resolves.toEqual({ code: "gateway_execution_assignment_pending" });
  });

  it("does not expose another company's gateway execution assignment", async () => {
    const state = fixture();
    const registered = await registerFixture(state);
    const nodeId = "nodeId" in registered ? registered.nodeId : "";
    state.intents.set(INTENT_A, { ...intentRow(readyIntent()), status: "dispatched", claimedGatewayId: nodeId });
    seedExecutionAssignment(state);

    await expect(readGatewayExecutionAssignment({
      gatewayId: nodeId,
      companyId: COMPANY_B,
      taskId: "task_1",
    }, state.dependencies)).rejects.toMatchObject({ code: "gateway_not_found" });
  });

  it("does not publish an assignment for an unknown task intent", async () => {
    const state = fixture();
    const registered = await registerFixture(state);
    const nodeId = "nodeId" in registered ? registered.nodeId : "";
    seedExecutionAssignment(state);

    await expect(readGatewayExecutionAssignment({
      gatewayId: nodeId,
      companyId: COMPANY_A,
      taskId: "task_missing",
    }, state.dependencies)).resolves.toEqual({ code: "gateway_execution_assignment_not_found" });
  });

  it("rejects a claim for the same task digest in a different HA group", async () => {
    const state = fixture();
    const registered = await registerFixture(state);
    const nodeId = "nodeId" in registered ? registered.nodeId : "";
    state.intents.set(INTENT_A, intentRow(readyIntent()));
    state.nodes.get(nodeId)!.haGroupId = GROUP_B;
    state.nodes.get(nodeId)!.companyDigest = companyDigest(COMPANY_A);

    await expect(claimGatewayTaskIntent({
      gatewayId: nodeId,
      companyId: COMPANY_A,
      taskId: "task_1",
      now: NOW,
    }, state.dependencies)).resolves.toEqual({ code: "gateway_intent_not_found" });
    expect(state.intents.get(INTENT_A)).toMatchObject({ status: "ready", claimedAt: null });
  });

  it("rejects claiming an intent when its project is no longer bound", async () => {
    const state = fixture();
    const registered = await registerFixture(state);
    const nodeId = "nodeId" in registered ? registered.nodeId : "";
    state.intents.set(INTENT_A, intentRow(readyIntent()));

    await expect(claimGatewayTaskIntent({
      gatewayId: nodeId,
      companyId: COMPANY_A,
      taskId: "task_1",
      now: NOW,
    }, state.dependencies)).resolves.toEqual({ code: "gateway_project_not_bound" });
    expect(state.intents.get(INTENT_A)).toMatchObject({ status: "ready", claimedAt: null });
  });

  it("rejects a second gateway from claiming an intent already owned by another node", async () => {
    const state = fixture();
    const registered = await registerFixture(state);
    const firstNodeId = "nodeId" in registered ? registered.nodeId : "";
    await bindGatewayProject({
      gatewayId: firstNodeId,
      companyId: COMPANY_A,
      projectId: "project_1",
      actorId: "user_1",
      now: NOW,
    }, state.dependencies);
    state.intents.set(INTENT_A, intentRow(readyIntent()));
    await expect(claimGatewayTaskIntent({
      gatewayId: firstNodeId,
      companyId: COMPANY_A,
      taskId: "task_1",
      now: NOW,
    }, state.dependencies)).resolves.toMatchObject({ status: "dispatched" });

    const secondNodeId = "6".repeat(32);
    state.nodes.set(secondNodeId, {
      ...state.nodes.get(firstNodeId)!,
      id: secondNodeId,
      installationDigest: digest("gateway-installation-second"),
      installationRef: "gateway-installation-second",
      role: "standby",
    });
    await expect(claimGatewayTaskIntent({
      gatewayId: secondNodeId,
      companyId: COMPANY_A,
      taskId: "task_1",
      now: new Date(NOW.getTime() + 1_000),
    }, state.dependencies)).resolves.toEqual({ code: "gateway_intent_not_found" });
    expect(state.intents.get(INTENT_A)).toMatchObject({
      claimedGatewayId: firstNodeId,
    });
  });

  it("does not complete a task intent before a gateway claims it", async () => {
    const state = fixture();
    const registered = await registerFixture(state);
    const nodeId = "nodeId" in registered ? registered.nodeId : "";
    state.intents.set(INTENT_A, {
      ...intentRow(readyIntent()),
      intentSnapshot: {},
    });

    await expect(completeGatewayTaskIntent({
      gatewayId: nodeId,
      companyId: COMPANY_A,
      taskId: "task_1",
      outcome: "succeeded",
      now: NOW,
    }, state.dependencies)).resolves.toEqual({ code: "gateway_intent_not_claimed" });
  });

  it("updates heartbeat state without accepting a cross-company node", async () => {
    const state = fixture();
    const registered = await registerFixture(state);
    const nodeId = "nodeId" in registered ? registered.nodeId : "";

    await expect(recordGatewayHeartbeat({
      gatewayId: nodeId,
      companyId: COMPANY_A,
      status: "online",
      epoch: 2,
      observedAt: NOW.toISOString(),
    }, state.dependencies)).resolves.toEqual({
      gatewayId: nodeId,
      haGroupId: GROUP_A,
      status: "online",
      epoch: 2,
      observedAt: NOW.toISOString(),
    });
    expect(state.nodes.get(nodeId)).toMatchObject({ status: "online", epoch: 2, lastSeenAt: NOW });
    expect(state.groups.get(GROUP_A)).toMatchObject({ status: "ready" });

    await expect(recordGatewayHeartbeat({
      gatewayId: nodeId,
      companyId: COMPANY_B,
      status: "online",
      epoch: 3,
      observedAt: NOW.toISOString(),
    }, state.dependencies)).resolves.toEqual({ code: "gateway_company_mismatch" });
  });

  it("reconciles a public endpoint through heartbeat and ignores loopback replacements", async () => {
    const state = fixture();
    const registered = await registerFixture(state);
    const nodeId = "nodeId" in registered ? registered.nodeId : "";

    await expect(recordGatewayHeartbeat({
      gatewayId: nodeId,
      companyId: COMPANY_A,
      status: "online",
      epoch: 2,
      observedAt: NOW.toISOString(),
      endpoint: "https://gateway-public.example.cn",
      endpointHints: ["https://gateway-public.example.cn"],
    }, state.dependencies)).resolves.toMatchObject({
      gatewayId: nodeId,
      haGroupId: GROUP_A,
      status: "online",
    });
    expect(state.nodes.get(nodeId)).toMatchObject({
      endpoint: "https://gateway-public.example.cn",
    });
    expect(state.groups.get(GROUP_A)).toMatchObject({
      endpointHints: ["https://gateway-public.example.cn"],
    });

    await expect(recordGatewayHeartbeat({
      gatewayId: nodeId,
      companyId: COMPANY_A,
      status: "online",
      epoch: 2,
      observedAt: NOW.toISOString(),
      endpoint: "http://127.0.0.1:43180",
      endpointHints: ["http://127.0.0.1:43180"],
    }, state.dependencies)).resolves.toMatchObject({ status: "online" });
    expect(state.nodes.get(nodeId)).toMatchObject({
      endpoint: "https://gateway-public.example.cn",
    });
    expect(state.groups.get(GROUP_A)).toMatchObject({
      endpointHints: ["https://gateway-public.example.cn"],
    });
  });

  it("projects Worker inventory and filters duplicate usage without storing request material", async () => {
    const state = fixture();
    const registered = await registerFixture(state);
    const nodeId = "nodeId" in registered ? registered.nodeId : "";
    const inventory = {
      gatewayId: nodeId,
      companyId: COMPANY_A,
      slots: [{
        slotId: SLOT_A,
        health: "healthy",
        lifecycle: "idle",
        pluginVersionRefs: ["plugin-v1"],
        agentVersionRef: "agent-v1",
        imageReference: `registry.internal/worker@sha256:${"a".repeat(64)}`,
        imageDigest: `sha256:${"a".repeat(64)}`,
        imageVersionId: "b".repeat(32),
      }],
      modelSites: [],
      observedAt: NOW.toISOString(),
    };

    await expect(recordGatewayInventory(inventory, state.dependencies)).resolves.toEqual({ applied: 1 });
    expect([...state.workers.values()][0]).toMatchObject({
      companyDigest: companyDigest(COMPANY_A),
      slotDigest: digest("gateway-slot\0" + SLOT_A),
      health: "healthy",
      lifecycle: "idle",
      projection: {
        pluginVersionRefs: ["plugin-v1"],
        imageReference: `registry.internal/worker@sha256:${"a".repeat(64)}`,
        imageDigest: `sha256:${"a".repeat(64)}`,
        imageVersionId: "b".repeat(32),
      },
    });

    const usage = {
      id: "4".repeat(32),
      companyId: COMPANY_A,
      gatewayId: nodeId,
      idempotencyKey: "usage-1",
      taskId: "task_1",
      attemptId: "attempt_1",
      requestId: "request_1",
      model: "fixture-model",
      channelRef: "fixture-channel",
      inputTokens: 10,
      outputTokens: 5,
      costUsd: 0.000123,
      measurement: "exact" as const,
      budgetVersion: 1,
      occurredAt: NOW.toISOString(),
    };
    await expect(applyGatewayUsageOnce(usage, state.dependencies)).resolves.toEqual({ applied: true, duplicate: false });
    await expect(applyGatewayUsageOnce(usage, state.dependencies)).resolves.toEqual({ applied: false, duplicate: true });
    expect(JSON.stringify([...state.usages.values()])).not.toContain("request_1");
  });

  it("projects only non-secret model site metadata into the company gateway inventory", async () => {
    const state = fixture();
    const registered = await registerFixture(state);
    const nodeId = "nodeId" in registered ? registered.nodeId : "";

    await expect(recordGatewayInventory({
      gatewayId: nodeId,
      companyId: COMPANY_A,
      slots: [],
      modelSites: [{
        siteId: "8".repeat(32),
        name: "Primary OpenAI",
        provider: "openai",
        protocol: "openai_responses",
        endpointHost: "provider.internal",
        modelCount: 2,
        models: ["gpt-5.2", "gpt-5.2-mini"],
        credentialVersion: 3,
        health: "healthy",
        configVersion: 4,
        scopeRef: "9".repeat(32),
      }],
      observedAt: NOW.toISOString(),
    }, state.dependencies)).resolves.toEqual({ applied: 1 });

    const projected = [...state.modelSites.values()][0];
    expect(projected).toMatchObject({
      companyDigest: companyDigest(COMPANY_A),
      siteDigest: "8".repeat(32),
      name: "Primary OpenAI",
      provider: "openai",
      protocol: "openai_responses",
      endpointHost: "provider.internal",
      modelCount: 2,
      models: ["gpt-5.2", "gpt-5.2-mini"],
      credentialVersion: 3,
      health: "healthy",
      configVersion: 4,
      scopeRef: "9".repeat(32),
    });
    expect(JSON.stringify(projected)).not.toMatch(
      /apiKey|authorization|ciphertext|encrypted|credentialName|upstreamBaseUrl|projectId|endpoint"/iu,
    );
    await expect(listGatewayModelSiteProjections({
      companyId: COMPANY_A,
      gatewayGroupId: GROUP_A,
    }, state.dependencies)).resolves.toEqual([{
      siteId: "8".repeat(32),
      scopeRef: "9".repeat(32),
      name: "Primary OpenAI",
      provider: "openai",
      protocol: "openai_responses",
      health: "healthy",
      models: ["gpt-5.2", "gpt-5.2-mini"],
      configVersion: 4,
    }]);
  });

  it("projects credential slot metadata without accepting recoverable values", async () => {
    const state = fixture();
    const registered = await registerFixture(state);
    const nodeId = "nodeId" in registered ? registered.nodeId : "";
    await bindGatewayProject({
      gatewayId: nodeId,
      companyId: COMPANY_A,
      projectId: "project_1",
      actorId: "user_1",
      now: NOW,
    }, state.dependencies);
    const credential = {
      projectId: gatewayProjectDigest("project_1"),
      name: "DATABASE_URL",
      purpose: "database" as const,
      version: 3,
      status: "configured" as const,
      scopeRef: "6".repeat(32),
      lastUsedAt: NOW.toISOString(),
    };

    await expect(recordGatewayInventory({
      gatewayId: nodeId,
      companyId: COMPANY_A,
      slots: [],
      modelSites: [],
      credentials: [credential],
      observedAt: NOW.toISOString(),
    }, state.dependencies)).resolves.toEqual({ applied: 1 });

    const projected = [...state.credentials.values()][0];
    expect(projected).toMatchObject({
      companyDigest: companyDigest(COMPANY_A),
      projectDigest: gatewayProjectDigest("project_1"),
      name: "DATABASE_URL",
      purpose: "database",
      credentialVersion: 3,
      status: "configured",
      scopeRef: "6".repeat(32),
      lastUsedAt: NOW,
    });
    expect(JSON.stringify(projected)).not.toMatch(
      /value|plaintext|ciphertext|encrypted|apiKey|authorization|environment/iu,
    );

    await expect(recordGatewayInventory({
      gatewayId: nodeId,
      companyId: COMPANY_A,
      slots: [],
      modelSites: [],
      credentials: [{ ...credential, value: "must-not-pass" }] as never,
      observedAt: NOW.toISOString(),
    }, state.dependencies)).resolves.toEqual({ code: "validation_failed" });
  });

  it("replaces a gateway model-site snapshot when a site disappears", async () => {
    const state = fixture();
    const registered = await registerFixture(state);
    const nodeId = "nodeId" in registered ? registered.nodeId : "";
    const site = {
      siteId: "8".repeat(32),
      name: "Primary OpenAI",
      provider: "openai",
      protocol: "openai_responses" as const,
      endpointHost: "provider.internal",
      modelCount: 2,
      models: ["gpt-5.2", "gpt-5.2-mini"],
      credentialVersion: 3,
      health: "healthy" as const,
      configVersion: 4,
      scopeRef: "9".repeat(32),
    };
    await recordGatewayInventory({
      gatewayId: nodeId,
      companyId: COMPANY_A,
      slots: [],
      modelSites: [site],
      observedAt: NOW.toISOString(),
    }, state.dependencies);
    expect(state.modelSites).toHaveLength(1);

    await expect(recordGatewayInventory({
      gatewayId: nodeId,
      companyId: COMPANY_A,
      slots: [],
      modelSites: [],
      observedAt: new Date(NOW.getTime() + 1_000).toISOString(),
    }, state.dependencies)).resolves.toEqual({ applied: 0 });
    expect(state.modelSites).toHaveLength(0);
  });

  it("does not let an older inventory snapshot restore a removed model site", async () => {
    const state = fixture();
    const registered = await registerFixture(state);
    const nodeId = "nodeId" in registered ? registered.nodeId : "";
    const newerSite = {
      siteId: "8".repeat(32),
      name: "Primary OpenAI",
      provider: "openai",
      protocol: "openai_responses" as const,
      endpointHost: "provider.internal",
      modelCount: 2,
      models: ["gpt-5.2", "gpt-5.2-mini"],
      credentialVersion: 3,
      health: "healthy" as const,
      configVersion: 5,
      scopeRef: "9".repeat(32),
    };
    await recordGatewayInventory({
      gatewayId: nodeId,
      companyId: COMPANY_A,
      slots: [],
      modelSites: [newerSite],
      observedAt: new Date(NOW.getTime() + 2_000).toISOString(),
    }, state.dependencies);

    await expect(recordGatewayInventory({
      gatewayId: nodeId,
      companyId: COMPANY_A,
      slots: [],
      modelSites: [{ ...newerSite, configVersion: 4 }],
      observedAt: NOW.toISOString(),
    }, state.dependencies)).resolves.toEqual({ applied: 0 });
    expect([...state.modelSites.values()][0]).toMatchObject({ configVersion: 5 });
  });

  it("treats a usage unique-key race as a duplicate", async () => {
    const state = fixture();
    const registered = await registerFixture(state);
    const nodeId = "nodeId" in registered ? registered.nodeId : "";
    const usage = {
      id: "7".repeat(32),
      companyId: COMPANY_A,
      gatewayId: nodeId,
      idempotencyKey: "usage-race",
      taskId: "task_1",
      attemptId: "attempt_1",
      requestId: "request_1",
      model: "fixture-model",
      channelRef: "fixture-channel",
      inputTokens: 10,
      outputTokens: 5,
      costUsd: 0.000123,
      measurement: "exact" as const,
      budgetVersion: 1,
      occurredAt: NOW.toISOString(),
    };
    state.tx.gatewayUsageProjection.findUnique.mockResolvedValueOnce(null);
    state.tx.gatewayUsageProjection.create.mockRejectedValueOnce(Object.assign(
      new Error("Unique constraint failed"),
      { code: "P2002", meta: { target: ["idempotencyKey"] } },
    ));

    await expect(applyGatewayUsageOnce(usage, state.dependencies)).resolves.toEqual({
      applied: false,
      duplicate: true,
    });
  });

  it("does not hide a different unique-key failure as duplicate usage", async () => {
    const state = fixture();
    const registered = await registerFixture(state);
    const nodeId = "nodeId" in registered ? registered.nodeId : "";
    const usage = {
      id: "8".repeat(32),
      companyId: COMPANY_A,
      gatewayId: nodeId,
      idempotencyKey: "usage-conflict",
      taskId: "task_1",
      attemptId: "attempt_1",
      requestId: "request_1",
      model: "fixture-model",
      channelRef: "fixture-channel",
      inputTokens: 10,
      outputTokens: 5,
      costUsd: 0.000123,
      measurement: "exact" as const,
      budgetVersion: 1,
      occurredAt: NOW.toISOString(),
    };
    const conflict = Object.assign(new Error("Unique constraint failed"), {
      code: "P2002",
      meta: { target: ["gatewayId", "sequence"] },
    });
    state.tx.gatewayUsageProjection.create.mockRejectedValueOnce(conflict);

    await expect(applyGatewayUsageOnce(usage, state.dependencies)).rejects.toBe(conflict);
  });

  it("recognizes the MariaDB adapter unique-index shape for usage duplicates", async () => {
    const state = fixture();
    const registered = await registerFixture(state);
    const nodeId = "nodeId" in registered ? registered.nodeId : "";
    const usage = {
      id: "9".repeat(32),
      companyId: COMPANY_A,
      gatewayId: nodeId,
      idempotencyKey: "usage-adapter-race",
      taskId: "task_1",
      attemptId: "attempt_1",
      requestId: "request_1",
      model: "fixture-model",
      channelRef: "fixture-channel",
      inputTokens: 10,
      outputTokens: 5,
      costUsd: 0.000123,
      measurement: "exact" as const,
      budgetVersion: 1,
      occurredAt: NOW.toISOString(),
    };
    state.tx.gatewayUsageProjection.create.mockRejectedValueOnce(Object.assign(
      new Error("Unique constraint failed"),
      {
        code: "P2002",
        meta: {
          driverAdapterError: {
            cause: {
              kind: "UniqueConstraintViolation",
              constraint: { index: "GatewayUsageProjection_idempotencyKey_key" },
            },
          },
        },
      },
    ));

    await expect(applyGatewayUsageOnce(usage, state.dependencies)).resolves.toEqual({
      applied: false,
      duplicate: true,
    });
  });

  it("creates an idempotent non-secret task intent only for the project's bound gateway group", async () => {
    const state = fixture();
    const registered = await registerFixture(state);
    const nodeId = "nodeId" in registered ? registered.nodeId : "";
    await bindGatewayProject({
      gatewayId: nodeId,
      companyId: COMPANY_A,
      projectId: "project_1",
      actorId: "user_1",
      now: NOW,
    }, state.dependencies);

    const input = {
      companyId: COMPANY_A,
      projectId: "project_1",
      taskId: "task_1",
      projectSlug: "humanthread",
      loopRunId: "loop_run_1",
      budgetVersion: 3,
      modelRouteRef: "route-1",
      modelPolicy: {
        provider: "fixture-provider",
        model: "fixture-model",
        fallback: "compatible_channel_only" as const,
      },
      workflowVersionRef: "workflow-v7",
      pluginVersionRefs: ["plugin-v1"],
      credentialRequirements: [{
        name: "DATABASE_URL_FIXTURE",
        purpose: "database" as const,
        version: 2,
      }],
      taskShortId: "HT100001",
      priority: 25,
      dueAt: "2026-10-29T12:00:00.000Z",
      idempotencyKey: "intent-task-1-v7",
      now: NOW,
    };

    const first = await createGatewayTaskIntent(input, state.dependencies);
    const second = await createGatewayTaskIntent(input, state.dependencies);
    expect(first).toMatchObject({
      taskId: "task_1",
      haGroupId: GROUP_A,
      status: "ready",
      created: true,
    });
    expect(second).toEqual({ ...first, created: false });
    expect(state.intents.size).toBe(1);
    expect(JSON.stringify([...state.intents.values()]))
      .not.toMatch(/apiKey|credentialValue|encryptedValue|privateKey|DATABASE_URL_FIXTURE=/u);
    await expect(createGatewayTaskIntent({
      ...input,
      companyId: COMPANY_B,
    }, state.dependencies)).resolves.toEqual({ code: "gateway_company_mismatch" });
  });

  it("does not queue a pinned intent for a model site outside the bound company and gateway group", async () => {
    const state = fixture();
    const registered = await registerFixture(state);
    const gatewayId = "nodeId" in registered ? registered.nodeId : "";
    await bindGatewayProject({ gatewayId, companyId: COMPANY_A, projectId: "project_1", actorId: "user_1", now: NOW }, state.dependencies);
    const siteId = "c".repeat(32);
    const input = {
      companyId: COMPANY_A, projectId: "project_1", taskId: "task_1", projectSlug: "humanthread", loopRunId: "loop_run_1",
      budgetVersion: 1, budgetLimitMicroUsd: 10_000, modelRouteRef: "model-1",
      modelPolicy: { provider: "deepseek", model: "model-1", siteId, fallback: "compatible_channel_only" as const },
      workflowVersionRef: "workflow-v1", pluginVersionRefs: [], credentialRequirements: [], taskShortId: "HT100001",
      priority: 10, idempotencyKey: "pinned-intent", now: NOW,
    };
    const site = { id: siteId, siteDigest: siteId, companyDigest: companyDigest(COMPANY_A), haGroupId: GROUP_A,
      provider: "deepseek", models: ["model-1"], health: "healthy" };
    for (const wrong of [null, { ...site, companyDigest: companyDigest(COMPANY_B) }, { ...site, haGroupId: GROUP_B },
      { ...site, provider: "other-provider" }, { ...site, health: "unavailable" }, { ...site, models: ["other-model"] }]) {
      if (wrong) state.modelSites.set(siteId, wrong);
      await expect(createGatewayTaskIntent(input, state.dependencies)).resolves.toEqual({ code: "gateway_execution_model_route_unavailable" });
      expect(state.intents.size).toBe(0);
    }
    state.modelSites.set(siteId, site);
    await expect(createGatewayTaskIntent(input, state.dependencies)).resolves.toMatchObject({ created: true });
    expect([...state.intents.values()][0]?.intentSnapshot).toMatchObject({ modelPolicy: input.modelPolicy });
  });

  it("rejects task intent creation when the project has no active gateway binding", async () => {
    const state = fixture();

    await expect(createGatewayTaskIntent({
      companyId: COMPANY_A,
      projectId: "project_unbound",
      taskId: "task_1",
      projectSlug: "humanthread",
      loopRunId: "loop_run_1",
      budgetVersion: 1,
      modelRouteRef: "route-1",
      modelPolicy: {
        provider: "fixture-provider",
        model: "fixture-model",
        fallback: "compatible_channel_only",
      },
      workflowVersionRef: "workflow-v1",
      pluginVersionRefs: [],
      credentialRequirements: [],
      taskShortId: "HT100001",
      priority: 10,
      idempotencyKey: "intent-unbound",
      now: NOW,
    }, state.dependencies)).resolves.toEqual({ code: "gateway_project_not_bound" });
    expect(state.intents.size).toBe(0);
  });

  it("creates a project binding only inside the company's HA group", async () => {
    const state = fixture();
    const registered = await registerFixture(state);
    const nodeId = "nodeId" in registered ? registered.nodeId : "";

    await expect(bindGatewayProject({
      gatewayId: nodeId,
      companyId: COMPANY_A,
      projectId: "project_1",
      actorId: "user_1",
      now: NOW,
    }, state.dependencies)).resolves.toMatchObject({
      projectId: "project_1",
      haGroupId: GROUP_A,
      status: "active",
    });
    expect(state.bindings.size).toBe(1);
    await expect(bindGatewayProject({
      gatewayId: nodeId,
      companyId: COMPANY_B,
      projectId: "project_2",
      actorId: "user_1",
      now: NOW,
    }, state.dependencies)).resolves.toEqual({ code: "gateway_company_mismatch" });
  });

  it("lists only active projects bound to the signed gateway company and HA group", async () => {
    const state = fixture();
    const registered = await registerFixture(state);
    const nodeId = "nodeId" in registered ? registered.nodeId : "";
    await bindGatewayProject({
      gatewayId: nodeId,
      companyId: COMPANY_A,
      projectId: "project_1",
      actorId: "user_1",
      now: NOW,
    }, state.dependencies);
    state.bindings.set("6".repeat(32), {
      id: "6".repeat(32),
      companyDigest: companyDigest(COMPANY_B),
      projectDigest: digest(["gateway-project", "project_2"].join("\0")),
      haGroupId: GROUP_B,
      status: "active",
      configVersion: 1,
      createdByDigest: digest("gateway-actor\0user_2"),
      createdAt: NOW,
      updatedAt: NOW,
    });

    await expect(listGatewayBoundProjects({
      gatewayId: nodeId,
      companyId: COMPANY_A,
    }, state.dependencies)).resolves.toEqual([{
      projectId: "project_1",
      name: "交付平台",
      configVersion: 1,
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
    await expect(listGatewayBoundProjects({
      gatewayId: nodeId,
      companyId: COMPANY_B,
    }, state.dependencies)).rejects.toMatchObject({ code: "gateway_not_found" });
  });

  it("maps platform environment purposes into the gateway credential catalog", async () => {
    const state = fixture();
    const registered = await registerFixture(state);
    const nodeId = "nodeId" in registered ? registered.nodeId : "";
    await bindGatewayProject({
      gatewayId: nodeId,
      companyId: COMPANY_A,
      projectId: "project_1",
      actorId: "user_1",
      now: NOW,
    }, state.dependencies);
    state.projects.set("project_1", {
      ...state.projects.get("project_1"),
      environmentConfiguration: {
        schemaVersion: 1,
        entries: [
          {
            id: "3".repeat(32),
            name: "HT_GIT_TOKEN",
            purpose: "Git HTTPS 访问令牌",
            executionTargets: ["worker"],
            sourceType: "humanthread",
            reference: "secret/humanthread/git",
            status: "configured",
            revision: 1,
          },
          {
            id: "4".repeat(32),
            name: "GIT_AUTHOR_NAME",
            purpose: "Worker 提交作者名称",
            executionTargets: ["worker"],
            sourceType: "project_file",
            reference: ".env",
            status: "configured",
            revision: 1,
          },
          {
            id: "5".repeat(32),
            name: "UNKNOWN_DECLARATION",
            purpose: "自定义用途",
            executionTargets: ["worker"],
            sourceType: "process",
            reference: "UNKNOWN_DECLARATION",
            status: "unverified",
            revision: 1,
          },
        ],
      },
    });

    const [project] = await listGatewayBoundProjects({
      gatewayId: nodeId,
      companyId: COMPANY_A,
    }, state.dependencies);

    expect(project?.credentialRequirements).toEqual([
      expect.objectContaining({ name: "HT_GIT_TOKEN", purpose: "git" }),
    ]);
  });

  it("switches a project to another gateway in the same company", async () => {
    const state = fixture();
    const first = await registerFixture(state);
    const firstNodeId = "nodeId" in first ? first.nodeId : "";
    const secondGroupId = "8".repeat(32);
    const secondNodeId = "9".repeat(32);
    state.groups.set(secondGroupId, {
      id: secondGroupId,
      companyDigest: companyDigest(COMPANY_A),
      displayName: "备用网关组",
      status: "ready",
      endpointHints: [],
      configVersion: 1,
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
    });
    state.nodes.set(secondNodeId, {
      id: secondNodeId,
      companyDigest: companyDigest(COMPANY_A),
      haGroupId: secondGroupId,
      installationDigest: digest("gateway-installation-backup"),
      installationRef: "gateway-backup",
      publicKey: "fixture-public-key",
      fingerprint: `sha256:${"9".repeat(64)}`,
      endpoint: "https://gateway-backup.internal",
      endpointHints: [],
      role: "leader",
      epoch: 1,
      status: "online",
      lastSeenAt: NOW,
      revokedAt: null,
      createdAt: NOW,
      updatedAt: NOW,
    });

    await bindGatewayProject({
      gatewayId: firstNodeId,
      companyId: COMPANY_A,
      projectId: "project_1",
      actorId: "user_1",
      now: NOW,
    }, state.dependencies);
    await expect(bindGatewayProject({
      gatewayId: secondNodeId,
      companyId: COMPANY_A,
      projectId: "project_1",
      actorId: "user_1",
      now: NOW,
    }, state.dependencies)).resolves.toMatchObject({
      projectId: "project_1",
      haGroupId: secondGroupId,
      status: "active",
      configVersion: 1,
    });

    const active = [...state.bindings.values()].filter((binding) => binding.status === "active");
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({ haGroupId: secondGroupId, configVersion: 1 });
    await expect(readGatewayProjectBinding({
      companyId: COMPANY_A,
      projectId: "project_1",
    }, state.dependencies)).resolves.toMatchObject({
      projectId: "project_1",
      gatewayGroupId: secondGroupId,
      displayName: "备用网关组",
      status: "active",
    });
  });

  it("does not switch a project gateway while frozen task intents are still active", async () => {
    const state = fixture();
    const registered = await registerFixture(state);
    const nodeId = "nodeId" in registered ? registered.nodeId : "";
    await bindGatewayProject({
      gatewayId: nodeId,
      companyId: COMPANY_A,
      projectId: "project_1",
      actorId: "user_1",
      now: NOW,
    }, state.dependencies);
    state.intents.set(INTENT_A, {
      ...intentRow(readyIntent()),
      projectDigest: digest(["gateway-project", "project_1"].join("\0")),
      status: "dispatched",
    });

    await expect(unbindGatewayProject({
      companyId: COMPANY_A,
      projectId: "project_1",
      actorId: "user_1",
      now: NOW,
    }, state.dependencies)).resolves.toEqual({ code: "gateway_project_has_active_tasks" });
    expect([...state.bindings.values()][0]).toMatchObject({ status: "active" });
  });

  it("unbinds a project gateway without touching another company's binding", async () => {
    const state = fixture();
    const registered = await registerFixture(state);
    const nodeId = "nodeId" in registered ? registered.nodeId : "";
    await bindGatewayProject({
      gatewayId: nodeId,
      companyId: COMPANY_A,
      projectId: "project_1",
      actorId: "user_1",
      now: NOW,
    }, state.dependencies);
    state.bindings.set("7".repeat(32), {
      id: "7".repeat(32),
      companyDigest: companyDigest(COMPANY_B),
      projectDigest: digest(["gateway-project", "project_2"].join("\0")),
      haGroupId: GROUP_B,
      status: "active",
      configVersion: 1,
      createdByDigest: digest("gateway-actor\0user_2"),
      createdAt: NOW,
      updatedAt: NOW,
    });

    await expect(unbindGatewayProject({
      companyId: COMPANY_A,
      projectId: "project_1",
      actorId: "user_1",
      now: NOW,
    }, state.dependencies)).resolves.toMatchObject({
      projectId: "project_1",
      status: "inactive",
    });
    expect([...state.bindings.values()].find((binding) => binding.projectDigest === digest(["gateway-project", "project_1"].join("\0"))))
      .toMatchObject({ status: "inactive", configVersion: 2 });
    expect([...state.bindings.values()].find((binding) => binding.id === "7".repeat(32)))
      .toMatchObject({ status: "active", configVersion: 1 });
  });

  it("uses CHAR(32) for every new gateway identifier and relation", () => {
    const schema = readFileSync(new URL("../../../prisma/schema.prisma", import.meta.url), "utf8");
    const models = [
      "GatewayHaGroup",
      "GatewayNode",
      "GatewayBindingToken",
      "GatewayProjectBinding",
      "GatewayTaskIntent",
      "GatewayEventInbox",
      "GatewayUsageProjection",
      "GatewayWorkerProjection",
      "GatewayPlatformOutbox",
    ];
    for (const model of models) {
      const block = schema.match(new RegExp(`model ${model} \\{[\\s\\S]*?\\n\\}`, "u"))?.[0] ?? "";
      expect(block, model).not.toBe("");
      for (const line of block.split("\n")) {
        if (!/^\s*(?:id|[A-Za-z][A-Za-z0-9_]*Id|companyDigest|projectDigest|taskDigest|slotDigest|attemptDigest|requestDigest|createdByDigest)\s+String/u.test(line)) continue;
        expect(line, `${model}: ${line.trim()}`).toContain("@db.Char(32)");
      }
      expect(block).not.toMatch(/^\s*companyId\s+String/mu);
      expect(block).not.toMatch(/bootstrapToken|apiKey|credentialValue|encryptedValue|privateKey/u);
    }
  });
});
