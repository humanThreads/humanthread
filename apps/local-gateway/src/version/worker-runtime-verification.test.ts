import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openGatewayDatabase, type GatewayDatabase } from "../persistence/sqlite";
import {
  createSqliteWorkerImageDriftStore,
  createWorkerRuntimeVersionVerifier,
  verifyWorkerRuntimeVersion,
  type FrozenWorkerRuntimeReference,
} from "./worker-runtime-verification";

const DIGEST_A = `sha256:${"a".repeat(64)}`;
const DIGEST_B = `sha256:${"b".repeat(64)}`;
const VERSION_A = "1".repeat(32);
const VERSION_B = "2".repeat(32);
const SLOT_ID = "5".repeat(32);

const paths: string[] = [];
const databases: GatewayDatabase[] = [];

afterEach(async () => {
  for (const database of databases.splice(0)) database.close();
  await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

function frozen(overrides: Partial<FrozenWorkerRuntimeReference> = {}): FrozenWorkerRuntimeReference {
  return {
    imageReference: `registry.internal/worker@${DIGEST_A}`,
    imageDigest: DIGEST_A,
    imageVersionId: VERSION_A,
    ...overrides,
  };
}

function report(overrides: Record<string, unknown> = {}) {
  return {
    slotId: SLOT_ID,
    taskId: "task-1",
    imageReference: `registry.internal/worker@${DIGEST_A}`,
    imageDigest: DIGEST_A,
    imageVersionId: VERSION_A,
    ...overrides,
  };
}

describe("Worker 实跑版本核对", () => {
  it("实际 digest/版本与冻结引用一致时通过", () => {
    expect(verifyWorkerRuntimeVersion({
      report: report({ packageVersions: { agent: "1.0.0" } }),
      frozen: frozen({ packageVersions: { agent: "1.0.0" } }),
      now: () => new Date("2026-11-04T00:00:00.000Z"),
    })).toEqual({
      ok: true,
      code: null,
      drift: false,
      reportedImageDigest: DIGEST_A,
      frozenImageDigest: DIGEST_A,
      verifiedAt: "2026-11-04T00:00:00.000Z",
    });
  });

  it("镜像 digest 漂移返回稳定错误码 worker_runtime_image_drift", () => {
    expect(verifyWorkerRuntimeVersion({
      report: report({
        imageDigest: DIGEST_B,
        imageReference: `registry.internal/worker@${DIGEST_B}`,
      }),
      frozen: frozen(),
    })).toMatchObject({
      ok: false,
      drift: true,
      code: "worker_runtime_image_drift",
      frozenImageDigest: DIGEST_A,
      reportedImageDigest: DIGEST_B,
    });
  });

  it("镜像引用或版本 id 不一致同样判定为镜像漂移", () => {
    expect(verifyWorkerRuntimeVersion({
      report: report({ imageReference: `registry.internal/worker@sha256:${"d".repeat(64)}` }),
      frozen: frozen(),
    })).toMatchObject({ ok: false, drift: true, code: "worker_runtime_image_drift" });
    expect(verifyWorkerRuntimeVersion({
      report: report({ imageVersionId: VERSION_B }),
      frozen: frozen(),
    })).toMatchObject({ ok: false, drift: true, code: "worker_runtime_image_drift" });
  });

  it("包版本不一致返回 worker_runtime_package_drift", () => {
    expect(verifyWorkerRuntimeVersion({
      report: report({ packageVersions: { agent: "1.0.1", env: "2.0.0" } }),
      frozen: frozen({ packageVersions: { agent: "1.0.0", env: "2.0.0" } }),
    })).toMatchObject({
      ok: false,
      drift: true,
      code: "worker_runtime_package_drift",
    });
  });

  it("上报内容非法或冻结引用缺失返回不可核对错误码（不算漂移）", () => {
    expect(verifyWorkerRuntimeVersion({
      report: report({ imageDigest: "latest" }),
      frozen: frozen(),
    })).toMatchObject({ ok: false, drift: false, code: "worker_runtime_version_report_invalid" });
    expect(verifyWorkerRuntimeVersion({
      report: report({ imageDigest: null }),
      frozen: frozen(),
    })).toMatchObject({ ok: false, drift: false, code: "worker_runtime_version_report_invalid" });
    expect(verifyWorkerRuntimeVersion({
      report: report(),
      frozen: frozen({ imageDigest: null, imageReference: null, imageVersionId: null }),
    })).toMatchObject({ ok: false, drift: false, code: "worker_runtime_frozen_reference_missing" });
  });
});

describe("Worker 镜像漂移阻断与审计", () => {
  async function fixture() {
    const root = await mkdtemp(join(tmpdir(), "humanthread-worker-drift-"));
    paths.push(root);
    const database = await openGatewayDatabase({
      path: join(root, "gateway.db"),
      mode: "single",
      dataDir: root,
    });
    databases.push(database);
    const store = createSqliteWorkerImageDriftStore(database);
    const verifier = createWorkerRuntimeVersionVerifier({
      database,
      getSlot: (slotId) => slotId === SLOT_ID
        ? {
            slotId,
            currentTaskId: "task-1",
            ...frozen({ packageVersions: { agent: "1.0.0" } }),
          }
        : null,
      now: () => new Date("2026-11-04T00:00:00.000Z"),
    });
    return { database, store, verifier };
  }

  it("漂移后阻断槽位接新任务，并落核对与漂移审计字段", async () => {
    const { verifier } = await fixture();
    const result = verifier.verify({
      slotId: SLOT_ID,
      taskId: "task-1",
      imageDigest: DIGEST_B,
      imageReference: `registry.internal/worker@${DIGEST_B}`,
      imageVersionId: VERSION_B,
    });
    expect(result).toMatchObject({ ok: false, drift: true, code: "worker_runtime_image_drift" });
    expect(verifier.isSlotBlocked(SLOT_ID)).toBe(true);
    expect(verifier.blockedSlotIds()).toEqual([SLOT_ID]);
    expect(verifier.driftAudit()).toEqual([
      expect.objectContaining({
        slotId: SLOT_ID,
        taskId: "task-1",
        code: "worker_runtime_image_drift",
        frozenImageDigest: DIGEST_A,
        reportedImageDigest: DIGEST_B,
        frozenVersionId: VERSION_A,
        reportedVersionId: VERSION_B,
        detectedAt: "2026-11-04T00:00:00.000Z",
      }),
    ]);
    expect(verifier.verificationAudit()).toEqual([
      expect.objectContaining({
        slotId: SLOT_ID,
        taskId: "task-1",
        code: "worker_runtime_image_drift",
        drift: true,
        reportedImageDigest: DIGEST_B,
        frozenImageDigest: DIGEST_A,
        verifiedAt: "2026-11-04T00:00:00.000Z",
      }),
    ]);
  });

  it("一致时记录通过审计且不阻断", async () => {
    const { verifier } = await fixture();
    expect(verifier.verify({
      slotId: SLOT_ID,
      taskId: "task-1",
      imageDigest: DIGEST_A,
      imageReference: `registry.internal/worker@${DIGEST_A}`,
      imageVersionId: VERSION_A,
      packageVersions: { agent: "1.0.0" },
    })).toMatchObject({ ok: true, drift: false });
    expect(verifier.isSlotBlocked(SLOT_ID)).toBe(false);
    expect(verifier.verificationAudit()).toEqual([
      expect.objectContaining({ slotId: SLOT_ID, code: null, drift: false }),
    ]);
  });

  it("包版本漂移同样阻断，并记录漂移的包差异", async () => {
    const { verifier } = await fixture();
    const result = verifier.verify({
      slotId: SLOT_ID,
      taskId: "task-1",
      imageDigest: DIGEST_A,
      imageVersionId: VERSION_A,
      packageVersions: { agent: "1.0.1" },
    });
    expect(result).toMatchObject({ ok: false, drift: true, code: "worker_runtime_package_drift" });
    expect(verifier.isSlotBlocked(SLOT_ID)).toBe(true);
    expect(verifier.driftAudit()[0]).toMatchObject({
      code: "worker_runtime_package_drift",
      packageDrift: [{ name: "agent", frozen: "1.0.0", reported: "1.0.1" }],
    });
  });

  it("运维显式清除漂移需要原因与操作人并落清除审计", async () => {
    const { verifier } = await fixture();
    verifier.verify({ slotId: SLOT_ID, imageDigest: DIGEST_B, imageVersionId: VERSION_B });
    expect(() => verifier.clearDrift({ slotId: SLOT_ID, reason: " ", operatorUserId: "user-1" }))
      .toThrow(expect.objectContaining({ code: "worker_image_drift_clear_reason_required" }));
    verifier.clearDrift({ slotId: SLOT_ID, reason: "已修复镜像并重启槽位", operatorUserId: "user-1" });
    expect(verifier.isSlotBlocked(SLOT_ID)).toBe(false);
    expect(verifier.clearAudit()).toEqual([
      expect.objectContaining({
        slotId: SLOT_ID,
        reason: "已修复镜像并重启槽位",
        operatorUserDigest: expect.stringMatching(/^[a-f0-9]{32}$/u),
        clearedAt: "2026-11-04T00:00:00.000Z",
      }),
    ]);
  });

  it("未知槽位上报返回 worker_slot_not_found", async () => {
    const { verifier } = await fixture();
    expect(() => verifier.verify({ slotId: "9".repeat(32), imageDigest: DIGEST_A }))
      .toThrow(expect.objectContaining({ code: "worker_slot_not_found" }));
  });
});
