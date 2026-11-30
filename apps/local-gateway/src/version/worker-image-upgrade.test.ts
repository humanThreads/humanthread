import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { openGatewayDatabase, type GatewayDatabase } from "../persistence/sqlite";
import { createSqliteGatewaySettingsStore } from "../settings/store";
import { createWorkerSupervisor } from "../worker/supervisor";
import type { WorkerRuntimeBackend } from "../worker/runtime/types";
import type { SelectedWorkerImageVersion } from "./worker-image-catalog";
import type { ContractedSelectedWorkerImageVersion } from "./worker-image-contract";
import {
  applyWorkerImageUpgrade,
  preflightWorkerImageUpgrade,
  rollbackWorkerImageVersion,
  workerImageLifecycleAudit,
  type WorkerImageUpgradeDependencies,
} from "./worker-image-upgrade";

const DIGEST_A = `sha256:${"a".repeat(64)}`;
const DIGEST_B = `sha256:${"b".repeat(64)}`;
const VERSION_A = "1".repeat(32);
const VERSION_B = "2".repeat(32);
const BASE_IMAGE = `sha256:${"c".repeat(64)}`;
const GATEWAY = { contractVersion: 2, schemaVersion: 7 } as const;

const paths: string[] = [];
const databases: GatewayDatabase[] = [];

afterEach(async () => {
  for (const database of databases.splice(0)) database.close();
  await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

function selectionA(): SelectedWorkerImageVersion {
  return {
    versionId: VERSION_A,
    sourceId: "3".repeat(32),
    sourceName: "标准 Worker",
    versionTag: "20261103",
    repository: "registry.internal/worker",
    digest: DIGEST_A,
    imageReference: `registry.internal/worker@${DIGEST_A}`,
  };
}

function targetB(): ContractedSelectedWorkerImageVersion {
  return {
    versionId: VERSION_B,
    sourceId: "3".repeat(32),
    sourceName: "标准 Worker",
    versionTag: "20261104",
    repository: "registry.internal/worker",
    digest: DIGEST_B,
    imageReference: `registry.internal/worker@${DIGEST_B}`,
    contract: {
      contractVersion: 2,
      schemaVersion: 7,
      baseImageDigest: BASE_IMAGE,
      channel: "stable",
    },
  };
}

const ACTOR = { userId: "user-1", companyId: "company-1", haGroupId: "a".repeat(32) };

async function fixture(options: {
  withSelection?: boolean;
  runningTaskCount?: number;
  diskFreeBytes?: number;
  inspectAvailable?: boolean;
  pullDigest?: string | null;
  probe?: boolean;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "humanthread-worker-image-upgrade-"));
  paths.push(root);
  const database = await openGatewayDatabase({
    path: join(root, "gateway.db"),
    mode: "single",
    dataDir: root,
  });
  databases.push(database);
  const settings = createSqliteGatewaySettingsStore(database);
  settings.save({
    expectedVersion: 0,
    workerRuntime: {
      kind: "docker" as const,
      image: `harbor.internal/humanthread/worker@sha256:${"a".repeat(64)}`,
      dataRoot: join(root, "data"),
      dataVolume: "worker-data",
      gatewayEndpoint: "http://127.0.0.1:43180",
    },
    modelAliases: [],
    residentSlots: 2,
    elasticLimit: 1,
    actor: { ...ACTOR },
    now: new Date("2026-11-01T08:00:00.000Z"),
  }, options.withSelection === false ? null : selectionA());
  const inspectImage = vi.fn(async () => ({ available: options.inspectAvailable ?? true }));
  const pullImage = vi.fn(async () => ({
    digest: options.pullDigest === null ? DIGEST_A : options.pullDigest ?? DIGEST_B,
  }));
  const probe = options.probe === undefined ? undefined : vi.fn(async () => options.probe!);
  const dependencies: WorkerImageUpgradeDependencies = {
    database,
    settings,
    gateway: { ...GATEWAY },
    inspectImage,
    pullImage,
    diskFreeBytes: () => options.diskFreeBytes ?? 10_000,
    runningTaskCount: () => options.runningTaskCount ?? 0,
    now: () => new Date("2026-11-04T00:00:00.000Z"),
  };
  return { database, settings, dependencies, inspectImage, pullImage, probe, root };
}

function upgradeInput(overrides: Record<string, unknown> = {}) {
  return {
    expectedVersion: 1,
    target: targetB(),
    actor: { ...ACTOR },
    requiredDiskBytes: 1_000,
    ...overrides,
  };
}

function insertFrozenSlot(database: GatewayDatabase): string {
  const slotId = "5".repeat(32);
  database.execute(`
    INSERT INTO gateway_worker_slots (
      slot_id, ha_group_id, capacity_kind, lifecycle, previous_lifecycle,
      health, block_reason, capabilities_json, current_task_id, runtime_id,
      image_reference, image_digest, image_version_id, updated_at
    ) VALUES (?, ?, 'resident', 'assigned', NULL, 'online', NULL, '[]', 'task-running', 'runtime-1', ?, ?, ?, ?)
  `, slotId, "a".repeat(32), selectionA().imageReference, DIGEST_A, VERSION_A, "2026-11-04T00:00:00.000Z");
  database.execute(`
    INSERT INTO gateway_worker_tasks (
      task_id, slot_id, ha_group_id, project_slug, task_short_id, task_path,
      capabilities_json, checkpoint_ref, checkpoint_json, fencing_epoch, created_at, updated_at
    ) VALUES ('task-running', ?, ?, 'humanthread', 'HT100137', '/data/humanthread/HT100137', '[]', NULL, NULL, 1, ?, ?)
  `, slotId, "a".repeat(32), "2026-11-04T00:00:00.000Z", "2026-11-04T00:00:00.000Z");
  return slotId;
}

describe("Worker 镜像升级预检", () => {
  it("预检通过需要 digest、契约、schema、磁盘、镜像可用且无运行任务", () => {
    const result = preflightWorkerImageUpgrade({
      target: targetB(),
      gateway: { ...GATEWAY },
      current: selectionA(),
      diskFreeBytes: 10_000,
      requiredDiskBytes: 1_000,
      imageAvailable: true,
      runningTaskCount: 0,
      allowRolling: false,
    });
    expect(result.ok).toBe(true);
    expect(result.checks.map((check) => check.key)).toEqual([
      "release", "digest", "contract", "schema", "disk", "image", "tasks",
    ]);
    expect(result.checks.every((check) => check.status === "pass")).toBe(true);
  });

  it("有运行中任务时，非滚动升级被拒绝（worker_image_upgrade_tasks_running）", () => {
    const blocked = preflightWorkerImageUpgrade({
      target: targetB(),
      gateway: { ...GATEWAY },
      current: selectionA(),
      diskFreeBytes: 10_000,
      requiredDiskBytes: 1_000,
      imageAvailable: true,
      runningTaskCount: 1,
      allowRolling: false,
    });
    expect(blocked).toMatchObject({ ok: false, code: "worker_image_upgrade_tasks_running" });
    expect(preflightWorkerImageUpgrade({
      target: targetB(),
      gateway: { ...GATEWAY },
      current: selectionA(),
      diskFreeBytes: 10_000,
      requiredDiskBytes: 1_000,
      imageAvailable: true,
      runningTaskCount: 1,
      allowRolling: true,
    })).toMatchObject({ ok: true });
  });

  it("负例：无 digest、契约不兼容、schema 落后、磁盘不足、镜像不可用、已是当前版本", () => {
    const base = {
      target: targetB(),
      gateway: { ...GATEWAY },
      current: selectionA(),
      diskFreeBytes: 10_000,
      requiredDiskBytes: 1_000,
      imageAvailable: true,
      runningTaskCount: 0,
      allowRolling: false,
    };
    expect(preflightWorkerImageUpgrade({
      ...base,
      target: { ...targetB(), digest: "latest", imageReference: "registry.internal/worker:latest" },
    })).toMatchObject({ ok: false, code: "worker_image_digest_required" });
    expect(preflightWorkerImageUpgrade({
      ...base,
      target: { ...targetB(), contract: { ...targetB().contract, contractVersion: 1 } },
    })).toMatchObject({ ok: false, code: "worker_image_contract_incompatible" });
    expect(preflightWorkerImageUpgrade({
      ...base,
      target: { ...targetB(), contract: { ...targetB().contract, schemaVersion: 8 } },
    })).toMatchObject({ ok: false, code: "worker_image_schema_incompatible" });
    expect(preflightWorkerImageUpgrade({ ...base, diskFreeBytes: 10 }))
      .toMatchObject({ ok: false, code: "worker_image_upgrade_disk_insufficient" });
    expect(preflightWorkerImageUpgrade({ ...base, imageAvailable: false }))
      .toMatchObject({ ok: false, code: "worker_image_unavailable" });
    expect(preflightWorkerImageUpgrade({ ...base, current: selectionB() }))
      .toMatchObject({ ok: false, code: "worker_image_already_current" });
  });
});

function selectionB(): SelectedWorkerImageVersion {
  const { contract: _contract, ...selection } = targetB();
  return selection;
}

describe("Worker 镜像升级", () => {
  it("拉取并校验 digest 后切换选择；运行中槽位保持冻结版本不被重启", async () => {
    const { dependencies, settings, database, pullImage } = await fixture();
    const slotId = insertFrozenSlot(database);
    const before = database.queryOne("SELECT * FROM gateway_worker_slots WHERE slot_id = ?", slotId);

    const result = await applyWorkerImageUpgrade(dependencies, upgradeInput());
    expect(result).toMatchObject({ ok: true, idempotent: false });
    expect(pullImage).toHaveBeenCalledTimes(1);
    expect(pullImage.mock.calls[0]![0]).toEqual({
      imageReference: targetB().imageReference,
      digest: DIGEST_B,
    });
    const current = settings.read({
      fallback: { workerRuntime: null, modelAliases: [], residentSlots: 2, elasticLimit: 1 },
    });
    expect(current.workerImageVersion).toMatchObject({
      versionId: VERSION_B,
      digest: DIGEST_B,
    });
    const after = database.queryOne("SELECT * FROM gateway_worker_slots WHERE slot_id = ?", slotId);
    expect(after).toEqual(before);
    expect(database.queryOne(
      "SELECT task_id FROM gateway_worker_tasks WHERE slot_id = ?",
      slotId,
    )?.task_id).toBe("task-running");
    expect(workerImageLifecycleAudit(database)).toEqual([
      expect.objectContaining({
        action: "upgrade",
        fromVersionId: VERSION_A,
        toVersionId: VERSION_B,
        result: "applied",
        rolledBack: false,
        schemaDowngraded: false,
      }),
    ]);
  });

  it("digest 校验失败时保留旧 digest 并返回 worker_image_digest_mismatch（失败即回滚）", async () => {
    const { dependencies, settings } = await fixture({ pullDigest: DIGEST_A });
    const result = await applyWorkerImageUpgrade(dependencies, upgradeInput());
    expect(result).toMatchObject({
      ok: false,
      code: "worker_image_digest_mismatch",
      rolledBack: true,
    });
    expect(settings.read({
      fallback: { workerRuntime: null, modelAliases: [], residentSlots: 2, elasticLimit: 1 },
    }).workerImageVersion).toMatchObject({ versionId: VERSION_A, digest: DIGEST_A });
    expect(workerImageLifecycleAudit(dependencies.database)).toEqual([
      expect.objectContaining({
        action: "upgrade",
        result: "failed",
        failureCode: "worker_image_digest_mismatch",
        rolledBack: true,
      }),
    ]);
  });

  it("拉取异常返回 worker_image_pull_failed 且不改选择", async () => {
    const { dependencies, settings } = await fixture();
    dependencies.pullImage = vi.fn(async () => {
      throw new Error("registry_unreachable");
    });
    await expect(applyWorkerImageUpgrade(dependencies, upgradeInput())).resolves.toMatchObject({
      ok: false,
      code: "worker_image_pull_failed",
      rolledBack: true,
    });
    expect(settings.read({
      fallback: { workerRuntime: null, modelAliases: [], residentSlots: 2, elasticLimit: 1 },
    }).workerImageVersion?.versionId).toBe(VERSION_A);
  });

  it("健康探针失败自动回滚到旧 digest（worker_image_upgrade_probe_failed）", async () => {
    const { dependencies, settings, probe } = await fixture({ probe: false });
    const result = await applyWorkerImageUpgrade(dependencies, {
      ...upgradeInput(),
      probe: probe!,
    });
    expect(result).toMatchObject({
      ok: false,
      code: "worker_image_upgrade_probe_failed",
      rolledBack: true,
    });
    expect(settings.read({
      fallback: { workerRuntime: null, modelAliases: [], residentSlots: 2, elasticLimit: 1 },
    }).workerImageVersion?.versionId).toBe(VERSION_A);
    expect(workerImageLifecycleAudit(dependencies.database)[0]).toMatchObject({
      result: "failed",
      failureCode: "worker_image_upgrade_probe_failed",
      rolledBack: true,
    });
  });

  it("有运行中任务且不允许滚动时拒绝升级，且不拉取镜像", async () => {
    const { dependencies, pullImage } = await fixture({ runningTaskCount: 1 });
    await expect(applyWorkerImageUpgrade(dependencies, upgradeInput({ allowRolling: false })))
      .resolves.toMatchObject({ ok: false, code: "worker_image_upgrade_tasks_running", rolledBack: false });
    expect(pullImage).not.toHaveBeenCalled();
  });

  it("幂等：同一 idempotencyKey 重复升级不重复变更设置", async () => {
    const { dependencies, settings } = await fixture();
    const input = upgradeInput({ idempotencyKey: "upgrade-20261104" });
    const first = await applyWorkerImageUpgrade(dependencies, input);
    expect(first).toMatchObject({ ok: true, idempotent: false });
    const versionAfterFirst = settings.read({
      fallback: { workerRuntime: null, modelAliases: [], residentSlots: 2, elasticLimit: 1 },
    }).version;
    const second = await applyWorkerImageUpgrade(dependencies, input);
    expect(second).toMatchObject({ ok: true, idempotent: true });
    expect(settings.read({
      fallback: { workerRuntime: null, modelAliases: [], residentSlots: 2, elasticLimit: 1 },
    }).version).toBe(versionAfterFirst);
    expect(workerImageLifecycleAudit(dependencies.database)).toHaveLength(1);
  });

  it("各设置版本冲突时返回 gateway_settings_version_conflict 且不拉取镜像", async () => {
    const { dependencies, pullImage } = await fixture();
    await expect(applyWorkerImageUpgrade(dependencies, upgradeInput({ expectedVersion: 9 })))
      .resolves.toMatchObject({ ok: false, code: "gateway_settings_version_conflict" });
    expect(pullImage).not.toHaveBeenCalled();
  });
});

describe("升级后的槽位行为", () => {
  it("升级后新任务使用新镜像，运行中任务与旧槽位继续使用冻结旧镜像", async () => {
    const { dependencies, settings, database, root } = await fixture();
    const runtime: WorkerRuntimeBackend = {
      start: vi.fn(async ({ slotId }) => ({ runtimeId: `runtime-${slotId}` })),
      restart: vi.fn(async ({ slotId }) => ({ runtimeId: `runtime-${slotId}-restarted` })),
      destroy: vi.fn(async () => undefined),
    };
    const supervisor = createWorkerSupervisor({
      database,
      dataRoot: join(root, "data"),
      runtime,
      residentSlots: 2,
      elasticLimit: 0,
      workerImage: () => {
        const selected = settings.read({
          fallback: { workerRuntime: null, modelAliases: [], residentSlots: 2, elasticLimit: 1 },
        }).workerImageVersion;
        return selected ? {
          imageReference: selected.imageReference,
          imageDigest: selected.digest,
          imageVersionId: selected.versionId,
        } : null;
      },
    });
    const initialImage = { imageReference: selectionA().imageReference, imageDigest: DIGEST_A, imageVersionId: VERSION_A };

    const oldLease = await supervisor.prepareTask({
      taskId: "task-old",
      haGroupId: "a".repeat(32),
      projectSlug: "humanthread",
      taskShortId: "HT100130",
      capabilities: [],
      checkpointRef: "checkpoints/old.json",
      fencingEpoch: 1,
    });
    await supervisor.startTask({
      taskId: "task-old",
      fencingEpoch: 1,
      gatewaySession: { endpoint: "http://127.0.0.1:43180", token: `htws_${"a".repeat(43)}` },
    });
    expect(runtime.start).toHaveBeenLastCalledWith(expect.objectContaining({
      slotId: oldLease.slotId,
      ...initialImage,
    }));
    expect(supervisor.getSlot(oldLease.slotId)).toMatchObject(initialImage);

    expect(await applyWorkerImageUpgrade(dependencies, upgradeInput())).toMatchObject({ ok: true });
    expect(workerImageLifecycleAudit(dependencies.database)).toHaveLength(1);

    const newLease = await supervisor.prepareTask({
      taskId: "task-new",
      haGroupId: "a".repeat(32),
      projectSlug: "humanthread",
      taskShortId: "HT100131",
      capabilities: [],
      checkpointRef: "checkpoints/new.json",
      fencingEpoch: 1,
    });
    await supervisor.startTask({
      taskId: "task-new",
      fencingEpoch: 1,
      gatewaySession: { endpoint: "http://127.0.0.1:43180", token: `htws_${"b".repeat(43)}` },
    });
    expect(newLease.slotId).not.toBe(oldLease.slotId);
    expect(runtime.start).toHaveBeenLastCalledWith(expect.objectContaining({
      slotId: newLease.slotId,
      imageReference: targetB().imageReference,
      imageDigest: DIGEST_B,
      imageVersionId: VERSION_B,
    }));
    expect(runtime.restart).not.toHaveBeenCalled();
    expect(supervisor.getSlot(oldLease.slotId)).toMatchObject(initialImage);
  });
});

describe("Worker 镜像回滚", () => {
  async function upgraded() {
    const fixtureState = await fixture();
    await applyWorkerImageUpgrade(fixtureState.dependencies, upgradeInput());
    return fixtureState;
  }

  it("显式回滚目标/原因/操作人并记录审计，schema 不降级", async () => {
    const { dependencies, settings } = await upgraded();
    const result = await rollbackWorkerImageVersion(dependencies, {
      expectedVersion: 2,
      target: { ...selectionA(), contract: targetB().contract },
      reason: "新镜像健康探针失败，回滚到 20261103",
      actor: { ...ACTOR },
    });
    expect(result).toMatchObject({
      ok: true,
      idempotent: false,
      schemaDowngraded: false,
      target: { versionId: VERSION_A, digest: DIGEST_A },
    });
    const current = settings.read({
      fallback: { workerRuntime: null, modelAliases: [], residentSlots: 2, elasticLimit: 1 },
    });
    expect(current.workerImageVersion?.versionId).toBe(VERSION_A);
    expect(workerImageLifecycleAudit(dependencies.database).find((operation) => (
      operation.action === "rollback"
    ))).toMatchObject({
      fromVersionId: VERSION_B,
      toVersionId: VERSION_A,
      reason: "新镜像健康探针失败，回滚到 20261103",
      actorUserDigest: expect.stringMatching(/^[a-f0-9]{32}$/u),
      result: "applied",
      schemaDowngraded: false,
    });
  });

  it("幂等：重复回滚到同一目标返回成功且不新增设置版本", async () => {
    const { dependencies, settings } = await upgraded();
    const rollback = {
      expectedVersion: 2,
      target: { ...selectionA(), contract: targetB().contract },
      reason: "回滚到上一版本",
      actor: { ...ACTOR },
    };
    await rollbackWorkerImageVersion(dependencies, rollback);
    const versionAfterRollback = settings.read({
      fallback: { workerRuntime: null, modelAliases: [], residentSlots: 2, elasticLimit: 1 },
    }).version;
    const repeat = await rollbackWorkerImageVersion(dependencies, {
      ...rollback,
      expectedVersion: versionAfterRollback,
    });
    expect(repeat).toMatchObject({ ok: true, idempotent: true });
    expect(settings.read({
      fallback: { workerRuntime: null, modelAliases: [], residentSlots: 2, elasticLimit: 1 },
    }).version).toBe(versionAfterRollback);
  });

  it("负例：缺原因、目标不在历史、无当前版本、目标契约不兼容", async () => {
    const { dependencies } = await upgraded();
    await expect(rollbackWorkerImageVersion(dependencies, {
      expectedVersion: 2,
      target: { ...selectionA(), contract: targetB().contract },
      reason: "   ",
      actor: { ...ACTOR },
    })).resolves.toMatchObject({ ok: false, code: "worker_image_rollback_reason_required" });

    await expect(rollbackWorkerImageVersion(dependencies, {
      expectedVersion: 2,
      target: {
        ...selectionA(),
        versionId: "9".repeat(32),
        contract: targetB().contract,
      },
      reason: "回滚到未使用版本",
      actor: { ...ACTOR },
    })).resolves.toMatchObject({ ok: false, code: "worker_image_rollback_target_invalid" });

    await expect(rollbackWorkerImageVersion(dependencies, {
      expectedVersion: 2,
      target: { ...selectionA(), contract: { ...targetB().contract, contractVersion: 1 } },
      reason: "契约不兼容回滚",
      actor: { ...ACTOR },
    })).resolves.toMatchObject({ ok: false, code: "worker_image_rollback_incompatible" });

    const fresh = await fixture({ withSelection: false });
    await expect(rollbackWorkerImageVersion(fresh.dependencies, {
      expectedVersion: 1,
      target: { ...selectionA(), contract: targetB().contract },
      reason: "无当前版本",
      actor: { ...ACTOR },
    })).resolves.toMatchObject({ ok: false, code: "worker_image_rollback_unavailable" });
  });

  it("设置版本冲突时拒绝回滚", async () => {
    const { dependencies } = await upgraded();
    await expect(rollbackWorkerImageVersion(dependencies, {
      expectedVersion: 1,
      target: { ...selectionA(), contract: targetB().contract },
      reason: "版本冲突",
      actor: { ...ACTOR },
    })).resolves.toMatchObject({ ok: false, code: "gateway_settings_version_conflict" });
  });
});
