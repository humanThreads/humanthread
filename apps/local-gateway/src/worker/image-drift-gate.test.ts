import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { openGatewayDatabase, type GatewayDatabase } from "../persistence/sqlite";
import { createSqliteWorkerImageDriftStore, createWorkerRuntimeVersionVerifier } from "../version/worker-runtime-verification";
import { createWorkerSupervisor, type WorkerSupervisor } from "./supervisor";
import { handleWorkerHttpRequest } from "./worker-http";
import type { WorkerRuntimeBackend } from "./runtime/types";

const DIGEST_A = `sha256:${"a".repeat(64)}`;
const DIGEST_B = `sha256:${"b".repeat(64)}`;
const VERSION_A = "1".repeat(32);
const VERSION_B = "2".repeat(32);
const HA_GROUP = "a".repeat(32);

const paths: string[] = [];
const databases: GatewayDatabase[] = [];

afterEach(async () => {
  for (const database of databases.splice(0)) database.close();
  await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function fixture(residentSlots = 2) {
  const root = await mkdtemp(join(tmpdir(), "humanthread-image-drift-gate-"));
  paths.push(root);
  const database = await openGatewayDatabase({
    path: join(root, "gateway.db"),
    mode: "single",
    dataDir: root,
  });
  databases.push(database);
  const driftStore = createSqliteWorkerImageDriftStore(database);
  const runtime: WorkerRuntimeBackend = {
    start: vi.fn(async ({ slotId }) => ({ runtimeId: `runtime-${slotId}` })),
    restart: vi.fn(async ({ slotId }) => ({ runtimeId: `runtime-${slotId}-restarted` })),
    destroy: vi.fn(async () => undefined),
  };
  const supervisor: WorkerSupervisor = createWorkerSupervisor({
    database,
    dataRoot: join(root, "data"),
    runtime,
    residentSlots,
    elasticLimit: 0,
    workerImage: {
      imageReference: `registry.internal/worker@${DIGEST_A}`,
      imageDigest: DIGEST_A,
      imageVersionId: VERSION_A,
    },
    imageDriftBlocked: (slotId) => driftStore.isBlocked(slotId),
  });
  const verifier = createWorkerRuntimeVersionVerifier({
    database,
    getSlot: (slotId) => supervisor.getSlot(slotId),
    now: () => new Date("2026-11-04T00:00:00.000Z"),
  });
  return { database, runtime, supervisor, driftStore, verifier };
}

function task(index: number) {
  return {
    taskId: `task-${index}`,
    haGroupId: HA_GROUP,
    projectSlug: "humanthread",
    taskShortId: `HT10013${index}`,
    capabilities: ["workspace.write"],
    checkpointRef: `checkpoints/attempt-${index}.json`,
    fencingEpoch: 1,
  };
}

async function startedTask(fixtureState: Awaited<ReturnType<typeof fixture>>, index: number) {
  const lease = await fixtureState.supervisor.prepareTask(task(index));
  await fixtureState.supervisor.startTask({
    taskId: lease.taskId,
    fencingEpoch: 1,
    gatewaySession: {
      endpoint: "http://127.0.0.1:43180",
      token: `htws_${"a".repeat(43)}`,
    },
  });
  return lease;
}

describe("Worker 镜像漂移阻断", () => {
  it("漂移槽位不再接新任务，未漂移槽位照常分配", async () => {
    const state = await fixture(2);
    const first = await startedTask(state, 1);
    state.verifier.verify({
      slotId: first.slotId,
      taskId: "task-1",
      imageDigest: DIGEST_B,
      imageReference: `registry.internal/worker@${DIGEST_B}`,
      imageVersionId: VERSION_B,
    });
    expect(state.verifier.isSlotBlocked(first.slotId)).toBe(true);

    const second = await state.supervisor.prepareTask(task(2));
    expect(second.slotId).not.toBe(first.slotId);
  });

  it("回滚/粘性指定到漂移槽位时返回稳定错误码 worker_image_drift_blocked", async () => {
    const state = await fixture(1);
    const first = await startedTask(state, 1);
    state.verifier.verify({
      slotId: first.slotId,
      imageDigest: DIGEST_B,
      imageVersionId: VERSION_B,
    });
    await expect(state.supervisor.prepareTask(task(2), { stickySlotId: first.slotId }))
      .rejects.toMatchObject({ code: "worker_image_drift_blocked" });
    await expect(state.supervisor.resumeTask({ taskId: "task-1", fencingEpoch: 1 }))
      .rejects.toMatchObject({ code: "worker_image_drift_blocked" });
    await expect(state.supervisor.startTask({ taskId: "task-1", fencingEpoch: 1 }))
      .rejects.toMatchObject({ code: "worker_image_drift_blocked" });
  });
});

describe("Worker 心跳实跑版本核对", () => {
  function heartbeatRequest(slotId: string, body: Record<string, unknown>): Request {
    return new Request("http://127.0.0.1:43180/worker/heartbeat", {
      method: "POST",
      headers: {
        authorization: `Bearer ${`htws_${"a".repeat(43)}`}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        taskId: "task-1",
        slotId,
        fencingEpoch: 1,
        ...body,
      }),
    });
  }

  function dependencies(
    state: Awaited<ReturnType<typeof fixture>>,
    slotId: string,
    verifyRuntimeVersion?: (input: {
      slotId: string;
      taskId: string;
      imageDigest?: string | null;
      imageReference?: string | null;
      imageVersionId?: string | null;
      packageVersions?: Record<string, string> | null;
    }) => Promise<void>,
  ) {
    return {
      supervisor: state.supervisor,
      resolveSession: async () => ({
        workerSessionId: "session-1",
        taskId: "task-1",
        slotId,
        fencingEpoch: 1,
      }),
      issueExecutionModelKey: async () => "model-key",
      ...(verifyRuntimeVersion ? { verifyRuntimeVersion } : {}),
    };
  }

  function verifierDependency(state: Awaited<ReturnType<typeof fixture>>) {
    return async (input: {
      slotId: string;
      taskId: string;
      imageDigest?: string | null;
      imageReference?: string | null;
      imageVersionId?: string | null;
      packageVersions?: Record<string, string> | null;
    }) => {
      const result = state.verifier.verify(input);
      if (!result.ok) {
        throw Object.assign(new Error(result.code ?? "worker_runtime_image_drift"), {
          code: result.code,
        });
      }
    };
  }

  it("心跳上报实际 digest 与冻结引用不一致时返回 409 worker_runtime_image_drift 并阻断槽位", async () => {
    const state = await fixture(1);
    const lease = await startedTask(state, 1);
    const response = await handleWorkerHttpRequest(
      heartbeatRequest(lease.slotId, {
        imageDigest: DIGEST_B,
        imageReference: `registry.internal/worker@${DIGEST_B}`,
        imageVersionId: VERSION_B,
      }),
      dependencies(state, lease.slotId, verifierDependency(state)),
    );
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: "worker_runtime_image_drift",
    });
    expect(state.verifier.isSlotBlocked(lease.slotId)).toBe(true);
  });

  it("心跳上报一致版本时通过并落核对审计", async () => {
    const state = await fixture(1);
    const lease = await startedTask(state, 1);
    const response = await handleWorkerHttpRequest(
      heartbeatRequest(lease.slotId, {
        imageDigest: DIGEST_A,
        imageReference: `registry.internal/worker@${DIGEST_A}`,
        imageVersionId: VERSION_A,
      }),
      dependencies(state, lease.slotId, verifierDependency(state)),
    );
    expect(response.status).toBe(200);
    expect(state.verifier.isSlotBlocked(lease.slotId)).toBe(false);
    expect(state.verifier.verificationAudit()).toHaveLength(1);
  });

  it("未上报版本的心跳保持向后兼容，不触发核对", async () => {
    const state = await fixture(1);
    const lease = await startedTask(state, 1);
    const verifyRuntimeVersion = vi.fn(async () => undefined);
    const response = await handleWorkerHttpRequest(
      heartbeatRequest(lease.slotId, {}),
      dependencies(state, lease.slotId, verifyRuntimeVersion),
    );
    expect(response.status).toBe(200);
    expect(verifyRuntimeVersion).not.toHaveBeenCalled();
  });
});
