import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openGatewayDatabase } from "../persistence/sqlite";
import { readManagementSession } from "./management-http";
import {
  createSqliteManagementSessionStore,
  MANAGEMENT_SESSION_COOKIE,
  type ManagementSessionStore,
} from "./management-session";

const paths: string[] = [];
const now = new Date("2026-11-01T08:00:00.000Z");
const scope = {
  userId: "user-1",
  companyId: "company_20260525154213_2dc7ba4b",
  haGroupId: "a".repeat(32),
  nodeId: "b".repeat(32),
};

afterEach(async () => {
  await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("local gateway management sessions", () => {
  it("stores only a SHA-256 token hash in SQLite", async () => {
    const database = await databaseHandle();
    const store = createSqliteManagementSessionStore(database);

    const token = store.create(scope, now);
    const row = database.queryOne("SELECT * FROM gateway_management_sessions");

    expect(token).toMatch(/^[A-Za-z0-9_-]{40,}$/u);
    expect(row?.session_hash).toBe(createHash("sha256").update(token).digest("hex"));
    expect(JSON.stringify(row)).not.toContain(token);
    database.close();
  });

  it("rejects expired and revoked management sessions", async () => {
    const database = await databaseHandle();
    const store = createSqliteManagementSessionStore(database);
    const expiringToken = store.create(scope, now);
    const revokedToken = store.create(scope, now);

    expect(store.resolve(expiringToken, new Date("2026-11-01T08:29:59.999Z"))).not.toBeNull();
    expect(store.resolve(expiringToken, new Date("2026-11-01T08:30:00.000Z"))).toBeNull();
    store.revoke(revokedToken);
    expect(store.resolve(revokedToken, now)).toBeNull();
    database.close();
  });

  it("recognizes a session only within its original company, HA group, and node scope", async () => {
    const database = await databaseHandle();
    const sessionStore = createSqliteManagementSessionStore(database);
    const token = sessionStore.create(scope, now);
    const request = new Request("https://gateway.example/management/settings", {
      headers: { cookie: `${MANAGEMENT_SESSION_COOKIE}=${token}` },
    });

    expect(readManagementSession(request, { sessionStore, scope, now: () => now })).toMatchObject(scope);
    expect(readManagementSession(request, {
      sessionStore,
      scope: { ...scope, companyId: "company-2" },
      now: () => now,
    })).toBeNull();
    expect(readManagementSession(request, {
      sessionStore,
      scope: { ...scope, haGroupId: "c".repeat(32) },
      now: () => now,
    })).toBeNull();
    expect(readManagementSession(request, {
      sessionStore,
      scope: { ...scope, nodeId: "d".repeat(32) },
      now: () => now,
    })).toBeNull();
    database.close();
  });
});

async function databaseHandle() {
  const root = await mkdtemp(join(tmpdir(), "humanthread-gateway-management-session-"));
  paths.push(root);
  return openGatewayDatabase({ path: join(root, "gateway.db"), mode: "single" });
}
