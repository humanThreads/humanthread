import { randomBytes } from "node:crypto";

import type { GatewayDatabase } from "../persistence/sqlite";

/**
 * Worker 引导令牌注册表。
 *
 * 每个槽位一条长期令牌写在网关自己的 SQLite（`gateway_worker_bootstrap_tokens`），
 * Worker Pod 只挂载这条令牌去换短期会话，不再由网关为每次会话签发并挂载 Secret。
 *
 * 生命周期约束（2026-11-30 修复）：
 * - `ensure` 幂等：槽位已有有效令牌就复用，槽位重建不会无限增行；
 * - `revoke` 必须与槽位销毁成对出现，否则销毁后旧令牌仍能换到会话；
 * - `resolve` 只认未撤销的令牌，且必须是 `htboot_` 前缀，避免把任意串当令牌查询。
 */
export interface WorkerBootstrapSlots {
  ensure(slotId: string): string;
  revoke(slotId: string): void;
  resolve(token: string): string | null;
}

export function createWorkerBootstrapSlots(
  database: GatewayDatabase,
  now: () => Date = () => new Date(),
): WorkerBootstrapSlots {
  return {
    ensure(slotId: string): string {
      const existing = database.queryOne(
        "SELECT token FROM gateway_worker_bootstrap_tokens WHERE slot_id = ? AND revoked_at IS NULL",
        slotId,
      );
      if (existing) return String(existing.token);
      // 表约束要求 40–128 字符；base64url(32B)=43 字符，加前缀共 50。
      const token = `htboot_${randomBytes(32).toString("base64url")}`;
      // slot_id 是主键：撤销过的槽位重建时复用同一行，而不是插新行。
      const revoked = database.queryOne(
        "SELECT slot_id FROM gateway_worker_bootstrap_tokens WHERE slot_id = ?",
        slotId,
      );
      if (revoked) {
        database.execute(
          "UPDATE gateway_worker_bootstrap_tokens SET token = ?, created_at = ?, revoked_at = NULL WHERE slot_id = ?",
          token,
          now().toISOString(),
          slotId,
        );
        return token;
      }
      database.execute(`
        INSERT INTO gateway_worker_bootstrap_tokens (slot_id, token, created_at, revoked_at)
        VALUES (?, ?, ?, NULL)
      `, slotId, token, now().toISOString());
      return token;
    },
    revoke(slotId: string): void {
      database.execute(
        "UPDATE gateway_worker_bootstrap_tokens SET revoked_at = ? WHERE slot_id = ? AND revoked_at IS NULL",
        now().toISOString(),
        slotId,
      );
    },
    resolve(token: string): string | null {
      if (!token.startsWith("htboot_")) return null;
      const row = database.queryOne(
        "SELECT slot_id FROM gateway_worker_bootstrap_tokens WHERE token = ? AND revoked_at IS NULL",
        token,
      );
      return row ? String(row.slot_id) : null;
    },
  };
}
