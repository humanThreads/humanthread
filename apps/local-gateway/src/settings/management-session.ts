import { createHash, randomBytes } from "node:crypto";

import type { GatewayDatabase } from "../persistence/sqlite";

const SESSION_TTL_MS = 30 * 60_000;

export interface ManagementSession {
  sessionId: string;
  userId: string;
  companyId: string;
  haGroupId: string;
  nodeId: string;
  expiresAt: string;
}

export interface ManagementSessionStore {
  create(input: Omit<ManagementSession, "sessionId" | "expiresAt">, now?: Date): string;
  resolve(token: string, now?: Date): ManagementSession | null;
  revoke(token: string): void;
}

export const MANAGEMENT_SESSION_COOKIE = "humanthread_gateway_admin_session";

export function createSqliteManagementSessionStore(database: GatewayDatabase): ManagementSessionStore {
  return {
    create(input, now = new Date()) {
      const token = randomBytes(32).toString("base64url");
      const tokenHash = hash(token);
      const sessionId = createHash("md5").update(`management-session\0${tokenHash}`).digest("hex");
      const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
      database.execute(`
        DELETE FROM gateway_management_sessions WHERE expires_at <= ?
      `, now.toISOString());
      database.execute(`
        INSERT INTO gateway_management_sessions (
          session_hash, session_id, user_id, company_id, company_digest,
          ha_group_id, ha_group_digest, node_id,
          expires_at, created_at, revoked_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      `,
      tokenHash,
      sessionId,
      input.userId,
      input.companyId,
      createHash("md5").update(`company\0${input.companyId}`).digest("hex"),
      input.haGroupId,
      createHash("md5").update(`ha-group\0${input.haGroupId}`).digest("hex"),
      input.nodeId,
      expiresAt.toISOString(),
      now.toISOString());
      return token;
    },
    resolve(token, now = new Date()) {
      if (!/^[A-Za-z0-9_-]{32,128}$/u.test(token)) return null;
      const row = database.queryOne(`
        SELECT session_id, user_id, company_id, ha_group_id, node_id, expires_at
        FROM gateway_management_sessions
        WHERE session_hash = ? AND revoked_at IS NULL
      `, hash(token));
      if (!row || Date.parse(String(row.expires_at)) <= now.getTime()) return null;
      return {
        sessionId: String(row.session_id),
        userId: String(row.user_id),
        companyId: String(row.company_id),
        haGroupId: String(row.ha_group_id),
        nodeId: String(row.node_id),
        expiresAt: String(row.expires_at),
      };
    },
    revoke(token) {
      if (!/^[A-Za-z0-9_-]{32,128}$/u.test(token)) return;
      database.execute(`
        UPDATE gateway_management_sessions SET revoked_at = ?
        WHERE session_hash = ? AND revoked_at IS NULL
      `, new Date().toISOString(), hash(token));
    },
  };
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
