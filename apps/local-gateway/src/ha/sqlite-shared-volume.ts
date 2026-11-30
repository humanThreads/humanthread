/**
 * SQLite 共享卷 adapter（设计文档 §U8）。
 *
 * 部署形态：`/var/lib/humanthread-ha/gateway-ha.db` 位于主备共享卷（RWX PVC/CephFS），
 * 只有当前 leader 能推进 fencing epoch 并写入权威状态。进程重启或切主后从该卷
 * 恢复凭证、预算、任务分配与 leader hint，不依赖本地网关库。
 *
 * 表内标识列按仓库规则保存小写 32 位 MD5 摘要（`CHAR(32)` 等价约束），
 * 不保存平台原始组/节点标识；业务值保存在 JSON 列中。
 */
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  assertFencingEpoch,
  assertReadableEpoch,
  assertSharedGroupId,
  assertSharedNow,
  assertSharedNodeId,
  assertSharedStateKey,
  evaluateSharedWrite,
  gatewayHaDigest,
  gatewayHaError,
  type SharedGatewayReadInput,
  type SharedGatewayRecord,
  type SharedGatewayState,
  type SharedGatewayWriteInput,
  type SharedFencingMeta,
} from "./shared-state";

export interface SqliteSharedVolumeState extends SharedGatewayState {
  readonly path: string;
  close(): void;
}

export function createSqliteSharedVolumeState(input: { path: string }): SqliteSharedVolumeState {
  if (typeof input.path !== "string" || input.path.trim() === "") {
    throw gatewayHaError("gateway_state_invalid", "共享状态卷路径不能为空");
  }
  const path = input.path === ":memory:" ? input.path : resolve(input.path);
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });

  const database = new DatabaseSync(path);
  database.exec("PRAGMA journal_mode = WAL");
  database.exec("PRAGMA busy_timeout = 5000");
  database.exec(`
    CREATE TABLE IF NOT EXISTS gateway_ha_group_state (
      group_digest TEXT PRIMARY KEY CHECK (length(group_digest) = 32),
      high_water_epoch INTEGER NOT NULL CHECK (high_water_epoch >= 0),
      leader_node_digest TEXT CHECK (leader_node_digest IS NULL OR length(leader_node_digest) = 32),
      updated_at TEXT NOT NULL
    )
  `);
  database.exec(`
    CREATE TABLE IF NOT EXISTS gateway_ha_shared_state (
      group_digest TEXT NOT NULL CHECK (length(group_digest) = 32),
      state_key TEXT NOT NULL,
      state_version INTEGER NOT NULL CHECK (state_version >= 1),
      fencing_epoch INTEGER NOT NULL CHECK (fencing_epoch >= 1),
      value_json TEXT NOT NULL,
      updated_by_digest TEXT NOT NULL CHECK (length(updated_by_digest) = 32),
      updated_at TEXT NOT NULL,
      PRIMARY KEY (group_digest, state_key)
    )
  `);

  const readMeta = (groupDigest: string): SharedFencingMeta => {
    const row = database.prepare(`
      SELECT high_water_epoch, leader_node_digest FROM gateway_ha_group_state WHERE group_digest = ?
    `).get(groupDigest) as { high_water_epoch: number; leader_node_digest: string | null } | undefined;
    return {
      highWaterEpoch: row ? Number(row.high_water_epoch) : 0,
      leaderNodeId: row?.leader_node_digest ?? null,
    };
  };

  const writeGroupMeta = (groupDigest: string, meta: SharedFencingMeta, updatedAt: string): void => {
    database.prepare(`
      INSERT INTO gateway_ha_group_state (group_digest, high_water_epoch, leader_node_digest, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(group_digest) DO UPDATE SET
        high_water_epoch = excluded.high_water_epoch,
        leader_node_digest = excluded.leader_node_digest,
        updated_at = excluded.updated_at
    `).run(groupDigest, meta.highWaterEpoch, meta.leaderNodeId, updatedAt);
  };

  const readRow = (groupDigest: string, key: string) => database.prepare(`
    SELECT group_digest, state_key, state_version, fencing_epoch, value_json, updated_by_digest, updated_at
    FROM gateway_ha_shared_state WHERE group_digest = ? AND state_key = ?
  `).get(groupDigest, key) as {
    group_digest: string;
    state_key: string;
    state_version: number;
    fencing_epoch: number;
    value_json: string;
    updated_by_digest: string;
    updated_at: string;
  } | undefined;

  const toRecord = <T>(groupId: string, row: {
    state_key: string;
    state_version: number;
    fencing_epoch: number;
    value_json: string;
    updated_by_digest: string;
    updated_at: string;
  }): SharedGatewayRecord<T> => ({
    groupId,
    key: row.state_key,
    value: JSON.parse(row.value_json) as T,
    fencingEpoch: Number(row.fencing_epoch),
    version: Number(row.state_version),
    updatedBy: row.updated_by_digest,
    updatedAt: row.updated_at,
  });

  const state: SqliteSharedVolumeState = {
    path,

    async read<T>(input: SharedGatewayReadInput): Promise<SharedGatewayRecord<T> | null> {
      const groupId = assertSharedGroupId(input.groupId);
      const key = assertSharedStateKey(input.key);
      const fencingEpoch = assertFencingEpoch(input.fencingEpoch);
      const groupDigest = gatewayHaDigest("ha-group", groupId);
      const meta = readMeta(groupDigest);
      assertReadableEpoch(meta.highWaterEpoch, fencingEpoch);
      const row = readRow(groupDigest, key);
      return row ? toRecord<T>(groupId, row) : null;
    },

    async write<T>(input: SharedGatewayWriteInput<T>): Promise<SharedGatewayRecord<T>> {
      const groupId = assertSharedGroupId(input.groupId);
      const key = assertSharedStateKey(input.key);
      const nodeId = assertSharedNodeId(input.nodeId);
      const fencingEpoch = assertFencingEpoch(input.fencingEpoch);
      const now = assertSharedNow(input.now);
      const groupDigest = gatewayHaDigest("ha-group", groupId);
      const nodeDigest = gatewayHaDigest("ha-node", nodeId);
      database.exec("BEGIN IMMEDIATE");
      try {
        const current = readMeta(groupDigest);
        const next = evaluateSharedWrite(current, { fencingEpoch, nodeId: nodeDigest });
        const previous = readRow(groupDigest, key);
        const record: SharedGatewayRecord<T> = {
          groupId,
          key,
          value: input.value,
          fencingEpoch,
          version: (previous ? Number(previous.state_version) : 0) + 1,
          updatedBy: nodeDigest,
          updatedAt: now.toISOString(),
        };
        writeGroupMeta(groupDigest, next, now.toISOString());
        database.prepare(`
          INSERT INTO gateway_ha_shared_state (
            group_digest, state_key, state_version, fencing_epoch, value_json, updated_by_digest, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(group_digest, state_key) DO UPDATE SET
            state_version = excluded.state_version,
            fencing_epoch = excluded.fencing_epoch,
            value_json = excluded.value_json,
            updated_by_digest = excluded.updated_by_digest,
            updated_at = excluded.updated_at
        `).run(
          groupDigest,
          key,
          record.version,
          fencingEpoch,
          JSON.stringify(input.value),
          nodeDigest,
          record.updatedAt,
        );
        database.exec("COMMIT");
        return record;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },

    async readHighWater(groupId: string): Promise<number> {
      const validated = assertSharedGroupId(groupId);
      return readMeta(gatewayHaDigest("ha-group", validated)).highWaterEpoch;
    },

    async listKeys(groupId: string): Promise<readonly string[]> {
      const validated = assertSharedGroupId(groupId);
      const rows = database.prepare(`
        SELECT state_key FROM gateway_ha_shared_state WHERE group_digest = ? ORDER BY state_key ASC
      `).all(gatewayHaDigest("ha-group", validated)) as Array<{ state_key: string }>;
      return rows.map((row) => row.state_key);
    },

    async inspect<T>(input: { groupId: string; key: string }): Promise<SharedGatewayRecord<T> | null> {
      const groupId = assertSharedGroupId(input.groupId);
      const key = assertSharedStateKey(input.key);
      const row = readRow(gatewayHaDigest("ha-group", groupId), key);
      return row ? toRecord<T>(groupId, row) : null;
    },

    close() {
      database.close();
    },
  };
  return state;
}
