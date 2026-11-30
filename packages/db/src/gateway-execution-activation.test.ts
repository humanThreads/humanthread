import { describe, expect, it } from "vitest";

import {
  activateGatewayExecutionTarget,
  buildGatewayExecutionAgentRunId,
  buildLoopNodeAttemptId,
  expireUnclaimedGatewayAssignments,
  GATEWAY_EXECUTION_CLAIM_TIMEOUT_CODE,
  GATEWAY_EXECUTION_CLAIM_TIMEOUT_EXHAUSTED_CODE,
  GATEWAY_EXECUTION_LEADER_HEARTBEAT_STALE_MS,
  parseGatewayExecutionTarget,
  readGatewayExecutionReadiness,
} from "./loop-runtime";
import {
  gatewayCompanyDigest,
  gatewayProjectDigest,
  gatewayTaskDigest,
  readGatewayExecutionAssignment,
} from "./local-gateway";

const NOW = new Date("2026-11-04T04:00:00.000Z");
const COMPANY_ID = "company_1";
const HA_GROUP_ID = "a".repeat(32);
const LEADER_NODE_ID = "b".repeat(32);
const STANDBY_NODE_ID = "c".repeat(32);
const PROJECT_ID = "project_1";
const TASK_ID = "task_1";
const RUN_ID = "loop_run_1";
const NODE_RUN_ID = "loop_node_run_1";
const BINDING_ID = "binding_1";
const PROFILE_ID = "profile_1";
const INTENT_ID = "d".repeat(32);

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

const BINDING_SNAPSHOT = {
  id: BINDING_ID,
  version: 3,
  createdByUserId: "user_owner",
  allowedAgentProfileIds: [PROFILE_ID],
  allowedProviders: ["codex"],
};

function gatewayExecutionSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    target: {
      type: "execution_gateway",
      companyId: COMPANY_ID,
      haGroupId: HA_GROUP_ID,
      installationId: "installation-a",
      ...overrides,
    },
    resolvedAt: NOW.toISOString(),
  };
}

function companyDigest() {
  return gatewayCompanyDigest(COMPANY_ID);
}

function leaderNode(overrides: Record<string, unknown> = {}) {
  return {
    id: LEADER_NODE_ID,
    haGroupId: HA_GROUP_ID,
    companyDigest: companyDigest(),
    installationDigest: "e".repeat(32),
    installationRef: "installation-a",
    publicKey: "fixture-public-key-is-not-a-secret",
    fingerprint: `sha256:${"1".repeat(64)}`,
    endpoint: "https://gateway.internal",
    role: "leader",
    epoch: 4,
    status: "online",
    lastSequence: 0,
    lastSeenAt: new Date(NOW.getTime() - 5_000),
    revokedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function standbyNode(overrides: Record<string, unknown> = {}) {
  return leaderNode({
    id: STANDBY_NODE_ID,
    role: "standby",
    installationDigest: "f".repeat(32),
    installationRef: "installation-b",
    ...overrides,
  });
}

function createState() {
  const tables: Record<string, Map<string, Record<string, unknown>>> = {
    project: new Map(),
    task: new Map(),
    loopVersion: new Map(),
    loopRun: new Map(),
    loopNodeRun: new Map(),
    loopNodeAttempt: new Map(),
    agentRun: new Map(),
    gatewayHaGroup: new Map(),
    gatewayNode: new Map(),
    gatewayProjectBinding: new Map(),
    gatewayTaskIntent: new Map(),
  };
  const events: Array<Record<string, unknown>> = [];
  const outbox: Array<Record<string, unknown>> = [];
  const sequences = new Map<string, number>();

  tables.project!.set(PROJECT_ID, {
    id: PROJECT_ID,
    companyId: COMPANY_ID,
    ownerType: "company",
    ownerUserId: null,
    spaceId: "space_1",
    name: "交付平台",
  });
  tables.task!.set(TASK_ID, {
    id: TASK_ID,
    projectId: PROJECT_ID,
    title: "实现网关执行",
    description: "执行网关下发",
    contentMarkdown: "把网关执行跑起来",
    taskBranch: "task/task-1",
    taskNumber: 1,
    shortId: "HT100001",
    createdAt: NOW,
  });
  tables.loopVersion!.set("loop_version_1", { id: "loop_version_1", graph: LOOP_GRAPH });
  tables.loopRun!.set(RUN_ID, {
    id: RUN_ID,
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    engineKind: "graph_v1",
    status: "pending",
    version: 7,
    projectionVersion: 3,
    loopVersionId: "loop_version_1",
    bindingSnapshot: BINDING_SNAPSHOT,
    executionSnapshot: gatewayExecutionSnapshot(),
    grantSnapshot: { automationGrantIds: [], grants: [] },
    runGraphSnapshot: null,
    createdAt: NOW,
  });
  tables.loopNodeRun!.set(NODE_RUN_ID, {
    id: NODE_RUN_ID,
    loopRunId: RUN_ID,
    nodeKey: "implement",
    activationNo: 1,
    status: "ready",
    selectedExecutionTarget: null,
    waitingReason: null,
    readinessEvidence: null,
    inputSnapshot: { goal: "deliver" },
    attemptCount: 0,
    version: 1,
    readyAt: NOW,
    startedAt: null,
    finishedAt: null,
    createdAt: NOW,
  });
  tables.gatewayHaGroup!.set(HA_GROUP_ID, {
    id: HA_GROUP_ID,
    companyDigest: companyDigest(),
    displayName: "上海主网关",
    status: "ready",
    endpointHints: [],
    configVersion: 1,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
  });
  tables.gatewayNode!.set(LEADER_NODE_ID, leaderNode());
  tables.gatewayNode!.set(STANDBY_NODE_ID, standbyNode({ status: "offline", lastSeenAt: null }));
  tables.gatewayProjectBinding!.set("binding_row_1", {
    id: "binding_row_1",
    companyDigest: companyDigest(),
    projectDigest: gatewayProjectDigest(PROJECT_ID),
    haGroupId: HA_GROUP_ID,
    status: "active",
    configVersion: 1,
    createdByDigest: "9".repeat(32),
    createdAt: NOW,
    updatedAt: NOW,
  });
  tables.gatewayTaskIntent!.set(INTENT_ID, {
    id: INTENT_ID,
    companyDigest: companyDigest(),
    haGroupId: HA_GROUP_ID,
    projectDigest: gatewayProjectDigest(PROJECT_ID),
    taskDigest: gatewayTaskDigest(TASK_ID),
    status: "ready",
    priority: 10,
    intentSnapshot: {
      taskId: TASK_ID,
      projectId: PROJECT_ID,
      projectSlug: "humanthread",
      loopRunId: RUN_ID,
      haGroupId: HA_GROUP_ID,
      budgetVersion: 1,
      budgetLimitMicroUsd: 0,
      modelRouteRef: "route-1",
      modelPolicy: { provider: "fixture-provider", model: "fixture-model", fallback: "compatible_channel_only" },
      workflowVersionRef: "workflow-1",
      pluginVersionRefs: [],
      credentialRequirements: [],
      taskShortId: "HT100001",
      priority: 10,
      idempotencyKey: "intent-1",
    },
    availableAt: NOW,
    claimedAt: null,
    claimedGatewayId: null,
    completedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
  });

  return { tables, events, outbox, sequences };
}

type FakeState = ReturnType<typeof createState>;

const CONDITION_KEYS = ["equals", "not", "gt", "gte", "lt", "lte", "in"] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date);
}

function comparable(value: unknown): number | string | null {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return value;
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return null;
  return String(value);
}

function equals(actual: unknown, expected: unknown): boolean {
  if (expected instanceof Date) {
    return actual instanceof Date
      ? actual.getTime() === expected.getTime()
      : comparable(actual) === expected.getTime();
  }
  return actual === expected;
}

function matches(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, expected]) => {
    if (key === "OR") return Array.isArray(expected) && expected.some((entry) => matches(row, entry as Record<string, unknown>));
    const actual = row[key];
    if (isPlainObject(expected)) {
      const keys = Object.keys(expected);
      if (keys.length > 0 && keys.every((part) => (CONDITION_KEYS as readonly string[]).includes(part))) {
        if ("equals" in expected && !equals(actual, expected.equals)) return false;
        if ("not" in expected && equals(actual, expected.not)) return false;
        if ("in" in expected && !(expected.in as unknown[]).some((entry) => equals(actual, entry))) return false;
        if ("gt" in expected) {
          const left = comparable(actual);
          const right = comparable(expected.gt);
          if (left === null || right === null || !(left > right)) return false;
        }
        if ("gte" in expected) {
          const left = comparable(actual);
          const right = comparable(expected.gte);
          if (left === null || right === null || !(left >= right)) return false;
        }
        if ("lt" in expected) {
          const left = comparable(actual);
          const right = comparable(expected.lt);
          if (left === null || right === null || !(left < right)) return false;
        }
        if ("lte" in expected) {
          const left = comparable(actual);
          const right = comparable(expected.lte);
          if (left === null || right === null || !(left <= right)) return false;
        }
        return true;
      }
      // Composite unique keys and relation filters both nest row fields.
      return matches(row, expected);
    }
    return equals(actual, expected);
  });
}

function orderRows(
  rows: Array<Record<string, unknown>>,
  orderBy: unknown,
): Array<Record<string, unknown>> {
  const orderings = Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : [];
  if (orderings.length === 0) return rows;
  return [...rows].sort((left, right) => {
    for (const ordering of orderings) {
      if (!isPlainObject(ordering)) continue;
      const [field, direction] = Object.entries(ordering)[0] ?? [];
      if (!field) continue;
      const a = comparable(left[field]);
      const b = comparable(right[field]);
      if (a === b) continue;
      if (a === null) return direction === "desc" ? 1 : -1;
      if (b === null) return direction === "desc" ? -1 : 1;
      const result = a < b ? -1 : 1;
      return direction === "desc" ? -result : result;
    }
    return 0;
  });
}

function applyUpdate(
  row: Record<string, unknown>,
  data: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(data).map(([key, value]) => {
    if (isPlainObject(value) && "increment" in value) {
      return [key, Number(row[key] ?? 0) + Number(value.increment)];
    }
    return [key, value];
  }));
}

function table(rows: Map<string, Record<string, unknown>>, primaryKey = "id") {
  const all = () => [...rows.values()];
  return {
    findUnique: async (args: { where: Record<string, unknown> }) =>
      all().find((row) => matches(row, args.where)) ?? null,
    findFirst: async (args: { where?: Record<string, unknown>; orderBy?: unknown } = {}) => {
      const matched = all().filter((row) => matches(row, args.where ?? {}));
      return orderRows(matched, args.orderBy)[0] ?? null;
    },
    findMany: async (args: { where?: Record<string, unknown>; orderBy?: unknown; take?: number } = {}) => {
      const matched = all().filter((row) => matches(row, args.where ?? {}));
      const ordered = orderRows(matched, args.orderBy);
      return typeof args.take === "number" ? ordered.slice(0, args.take) : ordered;
    },
    create: async (args: { data: Record<string, unknown> }) => {
      const created = { ...args.data };
      rows.set(String(created[primaryKey]), created);
      return structuredClone(created);
    },
    updateMany: async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      let count = 0;
      for (const row of rows.values()) {
        if (!matches(row, args.where)) continue;
        Object.assign(row, applyUpdate(row, args.data));
        count += 1;
      }
      return { count };
    },
    count: async (args: { where?: Record<string, unknown> } = {}) =>
      all().filter((row) => matches(row, args.where ?? {})).length,
  };
}

function createFakeDb(state: FakeState) {
  const loopRunTable = table(state.tables.loopRun!);
  const tx = {
    project: table(state.tables.project!),
    task: table(state.tables.task!),
    loopVersion: table(state.tables.loopVersion!),
    loopRun: {
      ...loopRunTable,
      findUnique: async (args: { where: Record<string, unknown> }) => {
        const row = await loopRunTable.findUnique(args);
        if (!row) return null;
        const loopVersion = state.tables.loopVersion!.get(String(row.loopVersionId));
        return { ...row, ...(loopVersion === undefined ? {} : { loopVersion }) };
      },
    },
    loopNodeRun: table(state.tables.loopNodeRun!),
    loopNodeAttempt: table(state.tables.loopNodeAttempt!),
    agentRun: table(state.tables.agentRun!),
    gatewayHaGroup: table(state.tables.gatewayHaGroup!),
    gatewayNode: table(state.tables.gatewayNode!),
    gatewayProjectBinding: table(state.tables.gatewayProjectBinding!),
    gatewayTaskIntent: table(state.tables.gatewayTaskIntent!),
    orchestrationAggregateSequence: {
      upsert: async (args: {
        where: { aggregateType_aggregateId: { aggregateType: string; aggregateId: string } };
        create: { aggregateType: string; aggregateId: string; sequence: number };
        update: { sequence: { increment: number } };
      }) => {
        const key = `${args.where.aggregateType_aggregateId.aggregateType}\u0000${args.where.aggregateType_aggregateId.aggregateId}`;
        const existing = state.sequences.get(key);
        if (existing !== undefined) {
          const next = existing + args.update.sequence.increment;
          state.sequences.set(key, next);
          return { sequence: next };
        }
        state.sequences.set(key, args.create.sequence);
        return { sequence: args.create.sequence };
      },
    },
    orchestrationEvent: {
      createMany: async (args: { data: Array<Record<string, unknown>> }) => {
        state.events.push(...args.data.map((entry) => structuredClone(entry)));
        return { count: args.data.length };
      },
    },
    outboxMessage: {
      createMany: async (args: { data: Array<Record<string, unknown>> }) => {
        state.outbox.push(...args.data.map((entry) => structuredClone(entry)));
        return { count: args.data.length };
      },
    },
  };
  const db = {
    $transaction: async <T>(callback: (transaction: typeof tx) => Promise<T>): Promise<T> => callback(tx),
    loopRun: { findUnique: tx.loopRun.findUnique },
  };
  return { db, tx };
}

function gatewayActivationInput(overrides: Record<string, unknown> = {}) {
  return {
    loopRunId: RUN_ID,
    projectId: PROJECT_ID,
    nodeRunId: NODE_RUN_ID,
    nodeRunVersion: 1,
    nodeKey: "implement",
    activationNo: 1,
    attemptCount: 0,
    inputSnapshot: { goal: "deliver" },
    occurredAt: NOW,
    correlationId: `loop:${RUN_ID}`,
    actor: { type: "system" as const, id: "loop-scheduler" },
    ...overrides,
  };
}

function fixture() {
  const state = createState();
  const { db, tx } = createFakeDb(state);
  return {
    state,
    db,
    tx,
    dependencies: { db: db as never, now: () => NOW },
  };
}

describe("parseGatewayExecutionTarget", () => {
  it("parses a frozen execution_gateway target with its company, HA group and installation", () => {
    expect(parseGatewayExecutionTarget(gatewayExecutionSnapshot())).toEqual({
      type: "execution_gateway",
      companyId: COMPANY_ID,
      haGroupId: HA_GROUP_ID,
      installationId: "installation-a",
    });
  });

  it("accepts a bare execution_gateway target so older frozen runs stay readable", () => {
    expect(parseGatewayExecutionTarget({ target: { type: "execution_gateway" }, resolvedAt: NOW.toISOString() })).toEqual({
      type: "execution_gateway",
      companyId: null,
      haGroupId: null,
      installationId: null,
    });
  });

  it("ignores non-gateway targets and rejects malformed gateway identity", () => {
    expect(parseGatewayExecutionTarget({ target: { type: "local_agent", agentProfileId: PROFILE_ID } })).toBeNull();
    expect(parseGatewayExecutionTarget(null)).toBeNull();
    expect(() => parseGatewayExecutionTarget({
      target: { type: "execution_gateway", haGroupId: "not-hex" },
    })).toThrow(/gateway/iu);
  });
});

describe("readGatewayExecutionReadiness", () => {
  it("is ready only while a fresh leader of the bound HA group is online", async () => {
    const { dependencies } = fixture();

    const ready = await readGatewayExecutionReadiness({
      projectId: PROJECT_ID,
      executionSnapshot: gatewayExecutionSnapshot(),
      bindingSnapshot: BINDING_SNAPSHOT,
      now: NOW,
    }, dependencies);

    expect(ready).toMatchObject({
      ready: true,
      reason: null,
      evidence: {
        bindingId: BINDING_ID,
        bindingVersion: 3,
        agentProfileId: PROFILE_ID,
        workerId: `gateway:${LEADER_NODE_ID}`,
      },
    });
    expect(ready.configurationVersion).toMatch(/^configuration:[a-f0-9]{64}$/u);
  });

  it("reports worker_offline without any lease when the leader heartbeat is stale", async () => {
    const { state, dependencies } = fixture();
    state.tables.gatewayNode!.set(LEADER_NODE_ID, leaderNode({
      lastSeenAt: new Date(NOW.getTime() - GATEWAY_EXECUTION_LEADER_HEARTBEAT_STALE_MS - 1_000),
    }));

    await expect(readGatewayExecutionReadiness({
      projectId: PROJECT_ID,
      executionSnapshot: gatewayExecutionSnapshot(),
      bindingSnapshot: BINDING_SNAPSHOT,
      now: NOW,
    }, dependencies)).resolves.toMatchObject({ ready: false, reason: "worker_offline" });
  });

  it("resolves the HA group from the active project binding when the frozen target is bare", async () => {
    const { dependencies } = fixture();

    await expect(readGatewayExecutionReadiness({
      projectId: PROJECT_ID,
      executionSnapshot: { target: { type: "execution_gateway" } },
      bindingSnapshot: BINDING_SNAPSHOT,
      now: NOW,
    }, dependencies)).resolves.toMatchObject({ ready: true });
  });

  it("holds the node with profile_not_allowed when the binding froze no Agent Profile identity", async () => {
    const { dependencies } = fixture();

    await expect(readGatewayExecutionReadiness({
      projectId: PROJECT_ID,
      executionSnapshot: gatewayExecutionSnapshot(),
      bindingSnapshot: { ...BINDING_SNAPSHOT, allowedAgentProfileIds: [] },
      now: NOW,
    }, dependencies)).resolves.toMatchObject({ ready: false, reason: "profile_not_allowed" });
  });
});

describe("activateGatewayExecutionTarget", () => {
  it("activates the gateway target into a running NodeRun, a running Attempt and a queued AgentRun", async () => {
    const { state, dependencies } = fixture();

    const result = await activateGatewayExecutionTarget(gatewayActivationInput(), dependencies);

    const attemptId = buildLoopNodeAttemptId(NODE_RUN_ID, 1);
    const agentRunId = buildGatewayExecutionAgentRunId(NODE_RUN_ID, 1);
    expect(result).toEqual({
      status: "activated",
      nodeRunId: NODE_RUN_ID,
      attemptId,
      agentRunId,
      attemptNo: 1,
      leaseGeneration: 0,
    });
    expect(state.tables.loopNodeRun!.get(NODE_RUN_ID)).toMatchObject({
      status: "running",
      selectedExecutionTarget: "execution_gateway",
      attemptCount: 1,
      version: 2,
    });
    expect(state.tables.loopNodeAttempt!.get(attemptId)).toMatchObject({
      loopNodeRunId: NODE_RUN_ID,
      attempt: 1,
      executorType: "local",
      status: "running",
      agentRunId,
      version: 1,
    });
    expect(state.tables.agentRun!.get(agentRunId)).toMatchObject({
      projectId: PROJECT_ID,
      loopRunId: RUN_ID,
      loopNodeRunId: NODE_RUN_ID,
      attempt: 1,
      agentProfileId: PROFILE_ID,
      status: "queued",
      leaseGeneration: 0,
      lastEventSequence: 0,
    });
    expect(state.tables.loopRun!.get(RUN_ID)).toMatchObject({ version: 8 });
    expect(state.events.filter((event) => event.eventType === "loop.node.activated")).toHaveLength(1);
  });

  it("makes the signed gateway assignment query read the real activation instead of pending", async () => {
    const { state, dependencies } = fixture();

    await expect(readGatewayExecutionAssignment({
      gatewayId: LEADER_NODE_ID,
      companyId: COMPANY_ID,
      taskId: TASK_ID,
    }, { db: dependencies.db as never })).resolves.toMatchObject({
      code: "gateway_execution_assignment_pending",
    });

    const activated = await activateGatewayExecutionTarget(gatewayActivationInput(), dependencies);
    expect(activated.status).toBe("activated");

    const source = await readGatewayExecutionAssignment({
      gatewayId: LEADER_NODE_ID,
      companyId: COMPANY_ID,
      taskId: TASK_ID,
    }, { db: dependencies.db as never });
    expect(source).toMatchObject({
      taskId: TASK_ID,
      projectId: PROJECT_ID,
      agentRunId: buildGatewayExecutionAgentRunId(NODE_RUN_ID, 1),
      loopRunId: RUN_ID,
      loopNodeRunId: NODE_RUN_ID,
      loopNodeAttemptId: buildLoopNodeAttemptId(NODE_RUN_ID, 1),
      attemptNo: 1,
      leaseGeneration: 0,
      acceptedThroughSequence: 0,
    });
    expect(state.tables.agentRun!.size).toBe(1);
  });

  it("is idempotent: a retried activation returns the same attempt and never duplicates the AgentRun", async () => {
    const { state, dependencies } = fixture();

    const first = await activateGatewayExecutionTarget(gatewayActivationInput(), dependencies);
    const second = await activateGatewayExecutionTarget(gatewayActivationInput(), dependencies);

    expect(first.status).toBe("activated");
    expect(second).toEqual({ ...first, status: "already_activated" });
    expect(state.tables.loopNodeAttempt!.size).toBe(1);
    expect(state.tables.agentRun!.size).toBe(1);
    expect(state.tables.loopNodeRun!.get(NODE_RUN_ID)).toMatchObject({ attemptCount: 1 });
    expect(state.events.filter((event) => event.eventType === "loop.node.activated")).toHaveLength(1);
  });

  it("does not fabricate a running Attempt while the gateway is offline", async () => {
    const { state, dependencies } = fixture();
    state.tables.gatewayNode!.set(LEADER_NODE_ID, leaderNode({
      status: "offline",
      lastSeenAt: new Date(NOW.getTime() - 10 * 60_000),
    }));

    const result = await activateGatewayExecutionTarget(gatewayActivationInput(), dependencies);

    expect(result).toMatchObject({
      status: "waiting_configuration",
      reason: "worker_offline",
      recipientUserId: "user_owner",
    });
    expect(state.tables.loopNodeAttempt!.size).toBe(0);
    expect(state.tables.agentRun!.size).toBe(0);
    expect(state.tables.loopNodeRun!.get(NODE_RUN_ID)).toMatchObject({
      status: "ready",
      attemptCount: 0,
      selectedExecutionTarget: null,
    });
  });

  it("keeps the attempt and lease generation stable across an HA leader switch", async () => {
    const { state, dependencies } = fixture();
    const first = await activateGatewayExecutionTarget(gatewayActivationInput(), dependencies);

    // Old leader loses leadership and its heartbeat goes stale; the standby is promoted.
    state.tables.gatewayNode!.set(LEADER_NODE_ID, leaderNode({
      role: "standby",
      status: "offline",
      lastSeenAt: new Date(NOW.getTime() - 10 * 60_000),
    }));
    state.tables.gatewayNode!.set(STANDBY_NODE_ID, standbyNode({
      role: "leader",
      status: "online",
      lastSeenAt: new Date(NOW.getTime() - 1_000),
    }));

    const readiness = await readGatewayExecutionReadiness({
      projectId: PROJECT_ID,
      executionSnapshot: gatewayExecutionSnapshot(),
      bindingSnapshot: BINDING_SNAPSHOT,
      now: NOW,
    }, dependencies);
    expect(readiness).toMatchObject({ ready: true, evidence: { workerId: `gateway:${STANDBY_NODE_ID}` } });

    const replay = await activateGatewayExecutionTarget(gatewayActivationInput(), dependencies);
    expect(replay).toEqual({ ...first, status: "already_activated" });
    expect(state.tables.loopNodeAttempt!.size).toBe(1);
    expect(state.tables.agentRun!.size).toBe(1);
    expect(state.tables.agentRun!.get(first.status === "activated" ? first.agentRunId : "")).toMatchObject({
      status: "queued",
      leaseGeneration: 0,
    });
  });

  it("requeues the node with a stable error code when the gateway never claims the assignment", async () => {
    const { state, dependencies } = fixture();
    const activated = await activateGatewayExecutionTarget(gatewayActivationInput(), dependencies);
    expect(activated.status).toBe("activated");
    if (activated.status !== "activated") return;

    const sweep = await expireUnclaimedGatewayAssignments({
      now: new Date(NOW.getTime() + 31 * 60_000),
    }, dependencies);

    expect(sweep).toEqual({ scanned: 1, expired: 1 });
    expect(state.tables.agentRun!.get(activated.agentRunId)).toMatchObject({
      status: "failed",
      exitReason: GATEWAY_EXECUTION_CLAIM_TIMEOUT_CODE,
    });
    expect(state.tables.loopNodeAttempt!.get(activated.attemptId)).toMatchObject({
      status: "failed",
      error: { code: GATEWAY_EXECUTION_CLAIM_TIMEOUT_CODE, agentRunId: activated.agentRunId },
    });
    expect(state.tables.loopNodeRun!.get(NODE_RUN_ID)).toMatchObject({
      status: "ready",
      selectedExecutionTarget: null,
      attemptCount: 1,
    });
    await expect(readGatewayExecutionAssignment({
      gatewayId: LEADER_NODE_ID,
      companyId: COMPANY_ID,
      taskId: TASK_ID,
    }, { db: dependencies.db as never })).resolves.toMatchObject({
      code: "gateway_execution_assignment_pending",
    });

    await expect(expireUnclaimedGatewayAssignments({
      now: new Date(NOW.getTime() + 90 * 60_000),
    }, dependencies)).resolves.toEqual({ scanned: 0, expired: 0 });
  });

  it("keeps the node Ready after the second claim timeout", async () => {
    const { state, dependencies } = fixture();
    const activateAgain = async (input: { nodeRunVersion: number; attemptCount: number }) => {
      const result = await activateGatewayExecutionTarget(gatewayActivationInput(input), dependencies);
      if (result.status !== "activated") throw new Error("gateway activation did not activate");
      return result;
    };
    const sweep = (offsetMinutes: number) => expireUnclaimedGatewayAssignments({
      now: new Date(NOW.getTime() + offsetMinutes * 60_000),
    }, dependencies);

    const first = await activateAgain({ nodeRunVersion: 1, attemptCount: 0 });
    await expect(sweep(31)).resolves.toEqual({ scanned: 1, expired: 1 });
    expect(state.tables.loopNodeRun!.get(NODE_RUN_ID)).toMatchObject({ status: "ready", attemptCount: 1 });

    const second = await activateAgain({
      nodeRunVersion: Number(state.tables.loopNodeRun!.get(NODE_RUN_ID)!.version),
      attemptCount: 1,
    });
    await expect(sweep(62)).resolves.toEqual({ scanned: 1, expired: 1 });

    // Two timeouts are still recoverable: the node returns to Ready with the
    // plain timeout code so the next activation may retry the assignment.
    expect(state.tables.loopNodeRun!.get(NODE_RUN_ID)).toMatchObject({
      status: "ready",
      attemptCount: 2,
      selectedExecutionTarget: null,
    });
    expect(state.tables.loopNodeAttempt!.get(second.attemptId)).toMatchObject({
      status: "failed",
      error: { code: GATEWAY_EXECUTION_CLAIM_TIMEOUT_CODE },
    });
    expect(state.tables.agentRun!.get(second.agentRunId)).toMatchObject({
      status: "failed",
      exitReason: GATEWAY_EXECUTION_CLAIM_TIMEOUT_CODE,
    });
    expect(first.attemptId).not.toBe(second.attemptId);
  });

  it("fails the node on the third claim timeout and stops reactivating", async () => {
    const { state, dependencies } = fixture();
    const activateAgain = async (input: { nodeRunVersion: number; attemptCount: number }) => {
      const result = await activateGatewayExecutionTarget(gatewayActivationInput(input), dependencies);
      if (result.status !== "activated") throw new Error("gateway activation did not activate");
      return result;
    };
    const sweep = (offsetMinutes: number) => expireUnclaimedGatewayAssignments({
      now: new Date(NOW.getTime() + offsetMinutes * 60_000),
    }, dependencies);

    await activateAgain({ nodeRunVersion: 1, attemptCount: 0 });
    await expect(sweep(31)).resolves.toEqual({ scanned: 1, expired: 1 });
    await activateAgain({
      nodeRunVersion: Number(state.tables.loopNodeRun!.get(NODE_RUN_ID)!.version),
      attemptCount: 1,
    });
    await expect(sweep(62)).resolves.toEqual({ scanned: 1, expired: 1 });
    const third = await activateAgain({
      nodeRunVersion: Number(state.tables.loopNodeRun!.get(NODE_RUN_ID)!.version),
      attemptCount: 2,
    });
    await expect(sweep(93)).resolves.toEqual({ scanned: 1, expired: 1 });

    expect(state.tables.loopNodeRun!.get(NODE_RUN_ID)).toMatchObject({
      status: "failed",
      selectedExecutionTarget: null,
      attemptCount: 3,
      finishedAt: new Date(NOW.getTime() + 93 * 60_000),
    });
    expect(state.tables.loopNodeAttempt!.get(third.attemptId)).toMatchObject({
      status: "failed",
      error: { code: GATEWAY_EXECUTION_CLAIM_TIMEOUT_EXHAUSTED_CODE },
    });
    expect(state.tables.agentRun!.get(third.agentRunId)).toMatchObject({
      status: "failed",
      exitReason: GATEWAY_EXECUTION_CLAIM_TIMEOUT_EXHAUSTED_CODE,
    });
    expect(state.tables.loopRun!.get(RUN_ID)).toMatchObject({
      status: "failed",
      statusReason: GATEWAY_EXECUTION_CLAIM_TIMEOUT_EXHAUSTED_CODE,
    });
    expect(state.events.filter((event) => event.eventType === "loop.node.failed")).toHaveLength(1);

    // The failed node is no longer a scheduler candidate: no fourth attempt.
    await expect(sweep(120)).resolves.toEqual({ scanned: 0, expired: 0 });
    expect(state.tables.loopNodeAttempt!.size).toBe(3);
    expect(state.tables.agentRun!.size).toBe(3);
  });

  it("leaves claimed assignments to the Worker lease recovery instead of expiring them", async () => {
    const { state, dependencies } = fixture();
    const activated = await activateGatewayExecutionTarget(gatewayActivationInput(), dependencies);
    if (activated.status !== "activated") throw new Error("activation failed");
    state.tables.agentRun!.set(activated.agentRunId, {
      ...state.tables.agentRun!.get(activated.agentRunId),
      status: "claimed",
      version: 2,
    });

    await expect(expireUnclaimedGatewayAssignments({
      now: new Date(NOW.getTime() + 31 * 60_000),
    }, dependencies)).resolves.toEqual({ scanned: 1, expired: 0 });
    expect(state.tables.loopNodeAttempt!.get(activated.attemptId)).toMatchObject({ status: "running" });
  });
});
