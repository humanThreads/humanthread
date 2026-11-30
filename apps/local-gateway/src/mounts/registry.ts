/**
 * 项目挂载点登记簿（设计文档 §6.4）。
 *
 * 规则：
 * - 一个项目可挂多个挂载点，均默认独立可写；登记唯一性由“项目 + 挂载点”保证；
 * - 目标路径不接受自定义，统一由 `normalizeMountSpec` 推导并校验；
 * - 迁移/删除前必须做活跃写入者检查：有活跃写锁时以 `mount_migration_blocked` 拒绝，
 *   避免搬移目录时与正在写入的 Worker 冲突；
 * - 当前为内存契约实现，持久化与页面/接口接入由后续任务完成。
 */
import type { MountLockManager } from "./lock";
import {
  mountError,
  mountKey,
  normalizeMountSpec,
  type MountHealth,
  type MountRef,
  type MountSpec,
  type MountSpecInput,
} from "./types";

export interface MountRecord extends MountSpec {
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** 更新只允许改可写性、容量、健康快照与后端；项目/挂载点/目标路径不可变。 */
export interface MountPatch {
  readonly backend?: string;
  readonly targetPath?: string;
  readonly writable?: boolean;
  readonly capacityBytes?: number;
  readonly health?: MountHealth;
}

/** 迁移前检查通过的结果；被拒绝时抛出 `mount_migration_blocked`。 */
export interface MountMigrationCheck {
  readonly ok: true;
  readonly mount: MountRecord;
  readonly activeWriter: null;
}

export interface MountRegistry {
  create(input: MountSpecInput): MountRecord;
  update(input: MountRef & { patch: MountPatch }): MountRecord;
  remove(ref: MountRef): Promise<void>;
  get(ref: MountRef): MountRecord | null;
  list(input: { projectSlug: string }): readonly MountRecord[];
  checkMigration(ref: MountRef): Promise<MountMigrationCheck>;
}

export function createMountRegistry(input: {
  lockManager: MountLockManager;
  now?: () => Date;
}): MountRegistry {
  const records = new Map<string, MountRecord>();
  const now = input.now ?? (() => new Date());

  const get = (ref: MountRef): MountRecord | null => records.get(mountKey(ref)) ?? null;

  const require = (ref: MountRef): MountRecord => {
    const record = get(ref);
    if (!record) {
      throw mountError("mount_not_found", `挂载点不存在：${mountKey(ref)}`);
    }
    return record;
  };

  const checkMigration = async (ref: MountRef): Promise<MountMigrationCheck> => {
    const mount = require(ref);
    const snapshot = await input.lockManager.inspect({
      projectSlug: mount.projectSlug,
      mountName: mount.mountName,
    });
    if (snapshot?.active) {
      throw mountError(
        "mount_migration_blocked",
        `挂载点 ${mount.targetPath} 存在活跃写入者 ${snapshot.owner}（epoch ${snapshot.epoch}），`
          + "请等待其释放或租约过期后再迁移",
      );
    }
    return { ok: true, mount, activeWriter: null };
  };

  return {
    create(specInput) {
      const spec = normalizeMountSpec(specInput);
      const key = mountKey({ projectSlug: spec.projectSlug, mountName: spec.mountName });
      if (records.has(key)) {
        throw mountError("mount_already_exists", `挂载点已存在：${spec.targetPath}`);
      }
      const timestamp = now().toISOString();
      const record: MountRecord = { ...spec, createdAt: timestamp, updatedAt: timestamp };
      records.set(key, record);
      return record;
    },
    update({ projectSlug, mountName, patch }) {
      const existing = require({ projectSlug, ...(mountName === undefined ? {} : { mountName }) });
      const merged: MountSpecInput = {
        projectSlug: existing.projectSlug,
        mountName: existing.mountName,
        backend: patch.backend ?? existing.backend,
        targetPath: patch.targetPath ?? existing.targetPath,
        writable: patch.writable ?? existing.writable,
        ...(patch.capacityBytes !== undefined
          ? { capacityBytes: patch.capacityBytes }
          : existing.capacityBytes === undefined
            ? {}
            : { capacityBytes: existing.capacityBytes }),
        ...(patch.health !== undefined
          ? { health: patch.health }
          : existing.health === undefined
            ? {}
            : { health: existing.health }),
      };
      const spec = normalizeMountSpec(merged);
      const record: MountRecord = { ...spec, createdAt: existing.createdAt, updatedAt: now().toISOString() };
      records.set(mountKey({ projectSlug: existing.projectSlug, mountName: existing.mountName }), record);
      return record;
    },
    async remove(ref) {
      await checkMigration(ref);
      records.delete(mountKey(ref));
    },
    get,
    list({ projectSlug }) {
      mountKey({ projectSlug });
      return [...records.values()]
        .filter((record) => record.projectSlug === projectSlug)
        .sort((left, right) => left.mountName.localeCompare(right.mountName, "en"));
    },
    checkMigration,
  };
}
