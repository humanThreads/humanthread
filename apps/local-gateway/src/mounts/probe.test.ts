import { describe, expect, it } from "vitest";

import { probeMount, withMountHealth, type MountProbeAdapter } from "./probe";
import { isMountError, mountError, normalizeMountSpec, type MountCapacity, type MountSpec } from "./types";

const spec = normalizeMountSpec({ projectSlug: "ht-demo", mountName: "main", backend: "nfs", writable: true });
const checkedAt = "2026-11-04T00:00:00.000Z";

function capacity(overrides: Partial<MountCapacity> = {}): MountCapacity {
  return { totalBytes: 1_000, availableBytes: 400, usedBytes: 600, ...overrides };
}

function adapter(overrides: Partial<MountProbeAdapter> = {}): MountProbeAdapter {
  return {
    kind: "local-fs",
    reachable: async () => true,
    capacity: async () => capacity(),
    ...overrides,
  };
}

describe("项目挂载点健康与容量探测", () => {
  it("可达且容量有效时返回健康与独立容量统计", async () => {
    const result = await probeMount(spec, { adapter: adapter(), now: () => new Date(checkedAt) });
    if (!result.ok) throw new Error(`expected healthy probe, got ${result.code}`);
    expect(result.health).toEqual({ status: "healthy", reason: null, checkedAt });
    expect(result.capacity).toEqual(capacity());
    expect(result.spec.targetPath).toBe("/projects/ht-demo/main");
    expect(result.checkedAt).toBe(checkedAt);
  });

  it("不可达返回稳定错误码，不抛裸错", async () => {
    const result = await probeMount(spec, {
      adapter: adapter({ reachable: async () => false }),
      now: () => new Date(checkedAt),
    });
    if (result.ok) throw new Error("expected unreachable probe");
    expect(result.code).toBe("mount_probe_unreachable");
    expect(result.health.status).toBe("unavailable");
    expect(result.health.reason).toBe("mount_probe_unreachable");
    expect(result.capacity).toBeNull();
    expect(result.health.checkedAt).toBe(checkedAt);
  });

  it("探针抛错时归一为 mount_probe_failed", async () => {
    const reachableFailure = await probeMount(spec, {
      adapter: adapter({
        reachable: () => {
          throw new Error("boom");
        },
      }),
    });
    if (reachableFailure.ok) throw new Error("expected failure");
    expect(reachableFailure.code).toBe("mount_probe_failed");
    expect(reachableFailure.health.reason).toBe("mount_probe_failed");

    const capacityFailure = await probeMount(spec, {
      adapter: adapter({
        capacity: async () => {
          throw new Error("statfs failed");
        },
      }),
    });
    if (capacityFailure.ok) throw new Error("expected failure");
    expect(capacityFailure.code).toBe("mount_probe_failed");
    expect(capacityFailure.capacity).toBeNull();
  });

  it("适配器已知稳定错误码原样上报（未配置 / MinIO 未物化）", async () => {
    for (const code of ["adapter_not_configured", "object_storage_requires_materialization"] as const) {
      const result = await probeMount(spec, {
        adapter: adapter({
          reachable: async () => {
            throw mountError(code, "后端不可用");
          },
        }),
      });
      if (result.ok) throw new Error(`expected ${code}`);
      expect(result.code).toBe(code);
      expect(result.health.status).toBe("unavailable");
    }
  });

  it("容量非法时返回 mount_probe_capacity_invalid", async () => {
    for (const value of [
      capacity({ availableBytes: -1, usedBytes: 1_001 }),
      capacity({ availableBytes: 1_001, usedBytes: 0 }),
      capacity({ totalBytes: 1.5, availableBytes: 0, usedBytes: 1.5 }),
      capacity({ totalBytes: 100, availableBytes: 50, usedBytes: 51 }),
    ]) {
      const result = await probeMount(spec, { adapter: adapter({ capacity: async () => value }) });
      if (result.ok) throw new Error("expected invalid capacity");
      expect(result.code).toBe("mount_probe_capacity_invalid");
      expect(result.capacity).toBeNull();
    }
  });

  it("可用空间低于水位线时降级为 degraded", async () => {
    const result = await probeMount(spec, {
      adapter: adapter({ capacity: async () => capacity({ availableBytes: 10, usedBytes: 990 }) }),
      lowWatermarkBytes: 100,
      now: () => new Date(checkedAt),
    });
    if (!result.ok) throw new Error("expected degraded probe");
    expect(result.health).toEqual({ status: "degraded", reason: "mount_capacity_low", checkedAt });
    expect(result.capacity.availableBytes).toBe(10);
  });

  it("各挂载点独立探测，容量互不影响", async () => {
    const assets = normalizeMountSpec({ projectSlug: "ht-demo", mountName: "assets", backend: "pvc" });
    const capacities = new Map<string, MountCapacity>([
      ["/projects/ht-demo/main", capacity({ totalBytes: 1_000, availableBytes: 500, usedBytes: 500 })],
      ["/projects/ht-demo/assets", capacity({ totalBytes: 2_000, availableBytes: 250, usedBytes: 1_750 })],
    ]);
    const perMount: MountProbeAdapter = {
      kind: "local-fs",
      reachable: async () => true,
      capacity: async (target: MountSpec) => {
        const value = capacities.get(target.targetPath);
        if (!value) throw new Error("unknown mount");
        return value;
      },
    };
    const main = await probeMount(spec, { adapter: perMount });
    const other = await probeMount(assets, { adapter: perMount });
    if (!main.ok || !other.ok) throw new Error("expected both probes healthy");
    expect(main.capacity).toEqual(capacities.get("/projects/ht-demo/main"));
    expect(other.capacity).toEqual(capacities.get("/projects/ht-demo/assets"));
  });

  it("withMountHealth 生成携带健康快照的新规格且不改原对象", () => {
    const health = { status: "healthy" as const, reason: null, checkedAt };
    const updated = withMountHealth(spec, health);
    expect(updated.health).toEqual(health);
    expect(updated.targetPath).toBe(spec.targetPath);
    expect(spec.health).toBeUndefined();
  });

  it("探测失败结果本身仍是稳定错误对象而非抛出", async () => {
    await expect(
      probeMount(spec, {
        adapter: adapter({
          capacity: async () => {
            throw mountError("mount_probe_capacity_invalid", "容量数据异常");
          },
        }),
      }),
    ).resolves.toMatchObject({ ok: false, code: "mount_probe_capacity_invalid" });
    expect(isMountError(mountError("mount_probe_failed", "探测失败"), "mount_probe_failed")).toBe(true);
  });
});
