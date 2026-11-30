/**
 * 项目挂载点 SQLite 登记簿。
 *
 * 只负责“登记与查询”，真实卷驱动与 Worker 挂载注入由运行时接入任务完成。
 * 作用域固定为 company + HA 组 + 项目，避免跨公司/跨项目读到别人的挂载点。
 */
import { createHash } from "node:crypto";

import type { GatewayDatabase } from "../persistence/sqlite";
import type { MountLockManager } from "./lock";
import type { MountMigrationCheck, MountPatch, MountRecord, MountRegistry } from "./registry";
import {
  mountError,
  mountKey,
  normalizeMountSpec,
  type MountRef,
  type MountSpecInput,
} from "./types";

export interface SqliteMountRegistryScope {
  companyId: string;
  haGroupId: string;
}

export function createSqliteMountRegistry(input: {
  database: GatewayDatabase;
  lockManager: MountLockManager;
  scope: SqliteMountRegistryScope;
  now?: () => Date;
}): MountRegistry {
  const now = input.now ?? (() => new Date());
  const companyDigest = digest(input.scope.companyId);
  const haGroupDigest = digest(input.scope.haGroupId);

  const projectDigest = (projectSlug: string): string => digest(projectSlug);

  const rowToRecord = (row: Record<string, unknown>): MountRecord => {
    const healthStatus = typeof row.health_status === "string" ? row.health_status : null;
    return {
      projectSlug: String(row.project_slug),
      mountName: String(row.mount_name),
      backend: row.backend as MountRecord["backend"],
      targetPath: String(row.target_path),
      writable: Number(row.writable) === 1,
      ...(typeof row.storage_source_id === "string" && row.storage_source_id ? { storageSourceId: row.storage_source_id } : {}),
      ...(typeof row.source === "string" && row.source ? { source: row.source } : {}),
      ...(row.capacity_bytes === null || row.capacity_bytes === undefined
        ? {}
        : { capacityBytes: Number(row.capacity_bytes) }),
      ...(healthStatus === null
        ? {}
        : {
            health: {
              status: healthStatus as "healthy" | "degraded" | "unavailable" | "unknown",
              reason: typeof row.health_reason === "string" ? row.health_reason : null,
              checkedAt: String(row.health_checked_at ?? ""),
            },
          }),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  };

  const find = (ref: MountRef): MountRecord | null => {
    const normalized = normalizeMountSpec({
      projectSlug: ref.projectSlug,
      ...(ref.mountName === undefined ? {} : { mountName: ref.mountName }),
      backend: "pvc",
    });
    const row = input.database.queryOne(
      `SELECT * FROM gateway_project_mounts
        WHERE company_digest = ? AND ha_group_digest = ? AND project_digest = ? AND mount_name = ?`,
      companyDigest,
      haGroupDigest,
      projectDigest(normalized.projectSlug),
      normalized.mountName,
    );
    return row ? rowToRecord(row) : null;
  };

  const require = (ref: MountRef): MountRecord => {
    const record = find(ref);
    if (!record) throw mountError("mount_not_found", `挂载点不存在：${mountKey(ref)}`);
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
        `挂载点 ${mount.targetPath} 存在活跃写入者 ${snapshot.owner}（epoch ${snapshot.epoch}），请等待释放或租约过期`,
      );
    }
    return { ok: true, mount, activeWriter: null };
  };

  return {
    create(specInput) {
      const spec = normalizeMountSpec(specInput);
      const key = mountKey({ projectSlug: spec.projectSlug, mountName: spec.mountName });
      if (find({ projectSlug: spec.projectSlug, mountName: spec.mountName })) {
        throw mountError("mount_already_exists", `挂载点已存在：${spec.targetPath}`);
      }
      const timestamp = now().toISOString();
      input.database.execute(
        `INSERT INTO gateway_project_mounts (
          mount_id, company_digest, ha_group_digest, project_digest, project_slug, mount_name,
          backend, target_path, writable, storage_source_id, source, capacity_bytes, health_status, health_reason,
          health_checked_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        digest(key),
        companyDigest,
        haGroupDigest,
        projectDigest(spec.projectSlug),
        spec.projectSlug,
        spec.mountName,
        spec.backend,
        spec.targetPath,
        spec.writable ? 1 : 0,
        spec.storageSourceId ?? null,
        spec.source ?? null,
        spec.capacityBytes ?? null,
        spec.health?.status ?? null,
        spec.health?.reason ?? null,
        spec.health?.checkedAt ?? null,
        timestamp,
        timestamp,
      );
      return require({ projectSlug: spec.projectSlug, mountName: spec.mountName });
    },
    update({ projectSlug, mountName, patch }) {
      const existing = require({ projectSlug, ...(mountName === undefined ? {} : { mountName }) });
      const merged: MountSpecInput = {
        projectSlug: existing.projectSlug,
        mountName: existing.mountName,
        backend: patch.backend ?? existing.backend,
        targetPath: patch.targetPath ?? existing.targetPath,
        writable: patch.writable ?? existing.writable,
        ...(existing.storageSourceId === undefined ? {} : { storageSourceId: existing.storageSourceId }),
        ...(existing.source === undefined ? {} : { source: existing.source }),
        ...(patch.capacityBytes !== undefined ? { capacityBytes: patch.capacityBytes } : {}),
        ...(patch.health !== undefined ? { health: patch.health } : {}),
      };
      const spec = normalizeMountSpec(merged);
      input.database.execute(
        `UPDATE gateway_project_mounts SET backend = ?, target_path = ?, writable = ?, storage_source_id = ?, source = ?,
          capacity_bytes = ?, health_status = ?, health_reason = ?, health_checked_at = ?, updated_at = ?
         WHERE company_digest = ? AND ha_group_digest = ? AND project_digest = ? AND mount_name = ?`,
        spec.backend,
        spec.targetPath,
        spec.writable ? 1 : 0,
        spec.storageSourceId ?? null,
        spec.source ?? null,
        spec.capacityBytes ?? null,
        spec.health?.status ?? null,
        spec.health?.reason ?? null,
        spec.health?.checkedAt ?? null,
        now().toISOString(),
        companyDigest,
        haGroupDigest,
        projectDigest(existing.projectSlug),
        existing.mountName,
      );
      return require({ projectSlug: existing.projectSlug, mountName: existing.mountName });
    },
    async remove(ref) {
      await checkMigration(ref);
      input.database.execute(
        `DELETE FROM gateway_project_mounts
          WHERE company_digest = ? AND ha_group_digest = ? AND project_digest = ? AND mount_name = ?`,
        companyDigest,
        haGroupDigest,
        projectDigest(ref.projectSlug),
        ref.mountName ?? "main",
      );
    },
    get: find,
    list({ projectSlug }) {
      const rows = input.database.queryAll(
        `SELECT * FROM gateway_project_mounts
          WHERE company_digest = ? AND ha_group_digest = ? AND project_digest = ?
          ORDER BY mount_name ASC`,
        companyDigest,
        haGroupDigest,
        projectDigest(projectSlug),
      );
      return rows.map(rowToRecord);
    },
    checkMigration,
  };
}

function digest(value: string): string {
  return createHash("md5").update(value).digest("hex");
}
