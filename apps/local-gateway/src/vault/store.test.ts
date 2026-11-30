import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openGatewayDatabase } from "../persistence/sqlite";
import { deriveGatewayPersistenceId } from "../persistence/gateway-id";
import { createCredentialEncryptionKey } from "./crypto";
import { createSqliteVaultStore } from "./store";
import {
  createCredentialGrantService,
  createSqliteCredentialGrantStore,
  revokeTaskCredentialAssignment,
  saveTaskCredentialAssignment,
} from "./grants";

const paths: string[] = [];

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-vault-"));
  paths.push(root);
  const database = await openGatewayDatabase({
    path: join(root, "gateway.db"),
    mode: "single",
    dataDir: root,
  });
  return {
    path: join(root, "gateway.db"),
    database,
    key: createCredentialEncryptionKey("fixture-credential-key-material-32"),
    store: createSqliteVaultStore(database),
  };
}

afterEach(async () => {
  await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("SQLite environment credential vault", () => {
  it("persists encrypted versions and never stores plaintext or raw scope identifiers", async () => {
    const { database, key, store } = await fixture();
    const metadata = await store.put({
      companyId: "company-a",
      projectId: "project-a",
      name: "GIT_TOKEN",
      purpose: "git",
      plaintext: "fixture-vault-value",
      expectedVersion: null,
      masterKey: key,
    });

    expect(metadata).toMatchObject({ version: 1, status: "configured" });
    const row = database.queryOne("SELECT * FROM gateway_environment_credentials");
    const serialized = JSON.stringify(row);
    expect(serialized).not.toContain("fixture-vault-value");
    expect(serialized).not.toContain("company-a");
    expect(serialized).not.toContain("project-a");
    expect(await store.readLatest({
      companyId: "company-a",
      projectId: "project-a",
      name: "GIT_TOKEN",
      masterKey: key,
    })).toMatchObject({ version: 1, value: "fixture-vault-value" });
    database.close();
  });

  it("stores an HMAC value fingerprint scoped to the company, project, name, and key", async () => {
    const { database, key, store } = await fixture();
    const input = {
      projectId: "project-a",
      name: "GIT_TOKEN",
      purpose: "git" as const,
      plaintext: "fixture-shared-vault-value",
      expectedVersion: null,
      masterKey: key,
    };
    const first = await store.put({ ...input, companyId: "company-a" });
    const second = await store.put({ ...input, companyId: "company-b" });
    const otherProject = await store.put({ ...input, companyId: "company-a", projectId: "project-b" });

    expect(first.fingerprint).toMatch(/^hmacv1:[a-f0-9]{64}$/u);
    expect(new Set([first.fingerprint, second.fingerprint, otherProject.fingerprint]).size).toBe(3);
    expect(JSON.stringify(database.queryAll("SELECT value_fingerprint FROM gateway_environment_credentials")))
      .not.toContain("fixture-shared-vault-value");
    database.close();
  });

  it("lists redacted credential metadata across versions for one project only", async () => {
    const { database, key, store } = await fixture();
    await store.put({
      companyId: "company-a",
      projectId: "project-a",
      name: "GIT_TOKEN",
      purpose: "git",
      plaintext: "fixture-secret-first-version",
      expectedVersion: null,
      masterKey: key,
    });
    await store.put({
      companyId: "company-a",
      projectId: "project-a",
      name: "GIT_TOKEN",
      purpose: "git",
      plaintext: "fixture-secret-second-version",
      expectedVersion: 1,
      masterKey: key,
    });
    await store.put({
      companyId: "company-a",
      projectId: "project-a",
      name: "DB_PASSWORD",
      purpose: "database",
      plaintext: "fixture-secret-database",
      expectedVersion: null,
      masterKey: key,
    });
    await store.put({
      companyId: "company-a",
      projectId: "project-b",
      name: "MCP_TOKEN",
      purpose: "mcp",
      plaintext: "fixture-secret-other-project",
      expectedVersion: null,
      masterKey: key,
    });

    const listed = await store.listMetadata({
      companyId: "company-a",
      projectId: "project-a",
    });

    expect(listed).toHaveLength(2);
    expect(listed).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "GIT_TOKEN", purpose: "git", version: 2, status: "configured" }),
      expect.objectContaining({ name: "DB_PASSWORD", purpose: "database", version: 1, status: "configured" }),
    ]));
    expect(JSON.stringify(listed)).not.toMatch(/fixture-secret|ciphertext|nonce|tag|project-a|company-a/iu);
    database.close();
  });

  it("keeps revoked latest versions visible as unavailable metadata", async () => {
    const { database, key, store } = await fixture();
    await store.put({
      companyId: "company-a",
      projectId: "project-a",
      name: "DB_PASSWORD",
      purpose: "database",
      plaintext: "fixture-secret-revoked",
      expectedVersion: null,
      masterKey: key,
    });
    await store.revoke({
      companyId: "company-a",
      projectId: "project-a",
      name: "DB_PASSWORD",
      version: 1,
    });

    await expect(store.listMetadata({
      companyId: "company-a",
      projectId: "project-a",
    })).resolves.toEqual([expect.objectContaining({
      name: "DB_PASSWORD",
      purpose: "database",
      version: 1,
      status: "revoked",
    })]);
    database.close();
  });

  it("rotates to a new version, retires the previous version, and rejects stale writes", async () => {
    const { database, key, store } = await fixture();
    await store.put({
      companyId: "company-a",
      projectId: "project-a",
      name: "DB_PASSWORD",
      purpose: "database",
      plaintext: "fixture-vault-value-v1",
      expectedVersion: null,
      masterKey: key,
    });
    const rotated = await store.put({
      companyId: "company-a",
      projectId: "project-a",
      name: "DB_PASSWORD",
      purpose: "database",
      plaintext: "fixture-vault-value-v2",
      expectedVersion: 1,
      masterKey: key,
    });

    expect(rotated).toMatchObject({ version: 2, status: "configured" });
    await expect(store.put({
      companyId: "company-a",
      projectId: "project-a",
      name: "DB_PASSWORD",
      purpose: "database",
      plaintext: "fixture-stale-value",
      expectedVersion: 1,
      masterKey: key,
    })).rejects.toMatchObject({ code: "credential_version_conflict" });
    expect(await store.readLatest({
      companyId: "company-a",
      projectId: "project-a",
      name: "DB_PASSWORD",
      masterKey: key,
    })).toMatchObject({ version: 2, value: "fixture-vault-value-v2" });
    database.close();
  });

  it("revokes a version and records metadata-only audit entries", async () => {
    const { database, key, store } = await fixture();
    await store.put({
      companyId: "company-a",
      projectId: "project-a",
      name: "MCP_TOKEN",
      purpose: "mcp",
      plaintext: "fixture-vault-value",
      expectedVersion: null,
      masterKey: key,
    });
    await store.revoke({
      companyId: "company-a",
      projectId: "project-a",
      name: "MCP_TOKEN",
      version: 1,
    });

    expect(await store.readLatest({
      companyId: "company-a",
      projectId: "project-a",
      name: "MCP_TOKEN",
      masterKey: key,
    })).toBeNull();
    const audit = database.queryAll("SELECT * FROM gateway_credential_audit ORDER BY occurred_at");
    expect(audit.map((row) => row.action)).toEqual(["created", "revoked"]);
    expect(JSON.stringify(audit)).not.toContain("fixture-vault-value");
    expect(JSON.stringify(audit)).not.toContain("company-a");
    expect(JSON.stringify(audit)).not.toContain("project-a");
    database.close();
  });

  it("reads one redacted metadata entry and deletes every version with actor-only audit", async () => {
    const { database, key, store } = await fixture();
    await store.put({
      companyId: "company-a",
      projectId: "project-a",
      name: "DB_PASSWORD",
      purpose: "database",
      plaintext: "fixture-vault-value",
      expectedVersion: null,
      masterKey: key,
      actorUserId: "user-a",
    });
    await store.put({
      companyId: "company-a",
      projectId: "project-a",
      name: "DB_PASSWORD",
      purpose: "database",
      plaintext: "fixture-vault-value-v2",
      expectedVersion: 1,
      masterKey: key,
      actorUserId: "user-a",
    });

    const metadata = await store.readMetadata({
      companyId: "company-a",
      projectId: "project-a",
      name: "DB_PASSWORD",
    });
    expect(metadata).toMatchObject({ name: "DB_PASSWORD", purpose: "database", version: 2, status: "configured" });
    expect(JSON.stringify(metadata)).not.toMatch(/fixture-vault-value|ciphertext|company-a|project-a/iu);

    await store.delete({
      companyId: "company-a",
      projectId: "project-a",
      name: "DB_PASSWORD",
      actorUserId: "user-a",
    });

    expect(await store.readMetadata({
      companyId: "company-a",
      projectId: "project-a",
      name: "DB_PASSWORD",
    })).toBeNull();
    expect(await store.readLatest({
      companyId: "company-a",
      projectId: "project-a",
      name: "DB_PASSWORD",
      masterKey: key,
    })).toBeNull();
    const audit = await store.listAudit({
      companyId: "company-a",
      projectId: "project-a",
      name: "DB_PASSWORD",
    });
    expect(audit.map((entry) => entry.action)).toEqual(["deleted", "rotated", "created"]);
    expect(audit[0]).toMatchObject({
      purpose: "database",
      version: 2,
      actorDigest: deriveGatewayPersistenceId("management-user", "user-a"),
      taskDigest: null,
    });
    expect(JSON.stringify(audit)).not.toMatch(/fixture-vault-value|user-a/iu);
    database.close();
  });

  it("lists project audit entries with actor and task digests but never values", async () => {
    const { database, key, store } = await fixture();
    await store.put({
      companyId: "company-a",
      projectId: "project-a",
      name: "GIT_TOKEN",
      purpose: "git",
      plaintext: "fixture-vault-value",
      expectedVersion: null,
      masterKey: key,
      actorUserId: "user-a",
    });
    const grants = createCredentialGrantService(createSqliteCredentialGrantStore({
      database,
      vault: store,
      companyId: "company-a",
      masterKey: key,
    }));
    await saveTaskCredentialAssignment(database, {
      workerSessionId: "worker-session-a",
      attemptId: "attempt-a",
      taskId: "task-a",
      projectId: "project-a",
      slotId: "a".repeat(32),
      credentialRequirements: [{ name: "GIT_TOKEN", purpose: "git", version: 1 }],
    });
    await grants.request({
      workerSessionId: "worker-session-a",
      attemptId: "attempt-a",
      taskId: "task-a",
      projectId: "project-a",
      slotId: "a".repeat(32),
      credentials: [{ name: "GIT_TOKEN", purpose: "git", version: 1 }],
    });

    const audit = await store.listAudit({
      companyId: "company-a",
      projectId: "project-a",
      limit: 10,
    });
    expect(audit.map((entry) => entry.action)).toEqual(["granted", "created"]);
    expect(audit[0]).toMatchObject({
      taskDigest: deriveGatewayPersistenceId("task", "task-a"),
      actorDigest: deriveGatewayPersistenceId("worker-session", "worker-session-a"),
    });
    expect(JSON.stringify(audit)).not.toContain("fixture-vault-value");
    expect(JSON.stringify(audit)).not.toContain("worker-session-a");
    database.close();
  });

  it("loads task grants from exact MD5 assignments and rejects cross-task sessions", async () => {
    const { database, key, store } = await fixture();
    await store.put({
      companyId: "company-a",
      projectId: "project-a",
      name: "GIT_TOKEN",
      purpose: "git",
      plaintext: "fixture-vault-value",
      expectedVersion: null,
      masterKey: key,
    });
    await saveTaskCredentialAssignment(database, {
      workerSessionId: "session-a",
      attemptId: "attempt-a",
      taskId: "task-a",
      projectId: "project-a",
      slotId: "a".repeat(32),
      credentialRequirements: [{ name: "GIT_TOKEN", purpose: "git", version: 1 }],
      pluginCredentialScopes: [{ name: "GIT_TOKEN", purpose: "git" }],
    });
    const grants = createSqliteCredentialGrantStore({
      database,
      vault: store,
      companyId: "company-a",
      masterKey: key,
    });

    await expect(grants.findAssignment("session-a")).resolves.toMatchObject({
      taskId: "task-a",
      credentialRequirements: [{ name: "GIT_TOKEN", purpose: "git", version: 1 }],
    });
    await expect(grants.findAssignment("session-b")).resolves.toBeNull();
    await expect(grants.readGrantedCredential({
      taskId: "task-b",
      projectId: "project-a",
      name: "GIT_TOKEN",
      purpose: "git",
      version: 1,
    })).resolves.toBeNull();
    database.close();
  });

  it("reloads the task credential binding after gateway restart without trusting request claims", async () => {
    const { database, path, key, store } = await fixture();
    await store.put({
      companyId: "company-a",
      projectId: "project-a",
      name: "GIT_TOKEN",
      purpose: "git",
      plaintext: "fixture-vault-value",
      expectedVersion: null,
      masterKey: key,
    });
    await saveTaskCredentialAssignment(database, {
      workerSessionId: "session-a",
      attemptId: "attempt-a",
      taskId: "task-a",
      projectId: "project-a",
      slotId: "a".repeat(32),
      credentialRequirements: [{ name: "GIT_TOKEN", purpose: "git", version: 1 }],
      pluginCredentialScopes: [{ name: "GIT_TOKEN", purpose: "git" }],
    });
    database.close();

    const reopened = await openGatewayDatabase({
      path,
      mode: "single",
    });
    const reopenedStore = createSqliteVaultStore(reopened);
    const grants = createSqliteCredentialGrantStore({
      database: reopened,
      vault: reopenedStore,
      companyId: "company-a",
      masterKey: key,
    });
    await expect(grants.findAssignment("session-a")).resolves.toMatchObject({
      taskId: "task-a",
      attemptId: "attempt-a",
      projectId: "project-a",
      credentialRequirements: [{ name: "GIT_TOKEN", purpose: "git", version: 1 }],
    });
    await expect(grants.readGrantedCredential({
      taskId: "task-a",
      projectId: "project-a",
      name: "GIT_TOKEN",
      purpose: "git",
      version: 1,
    })).resolves.toMatchObject({ value: "fixture-vault-value", version: 1 });
    reopened.close();
  });

  it("uses the rotated credential version and rejects all grants after revocation", async () => {
    const { database, key, store } = await fixture();
    await store.put({
      companyId: "company-a",
      projectId: "project-a",
      name: "GIT_TOKEN",
      purpose: "git",
      plaintext: "fixture-vault-value-v1",
      expectedVersion: null,
      masterKey: key,
    });
    await saveTaskCredentialAssignment(database, {
      workerSessionId: "session-a",
      attemptId: "attempt-a",
      taskId: "task-a",
      projectId: "project-a",
      slotId: "a".repeat(32),
      pluginCredentialScopes: [{ name: "GIT_TOKEN", purpose: "git" }],
      credentialRequirements: [{ name: "GIT_TOKEN", purpose: "git", version: 2 }],
    });
    await store.put({
      companyId: "company-a",
      projectId: "project-a",
      name: "GIT_TOKEN",
      purpose: "git",
      plaintext: "fixture-vault-value-v2",
      expectedVersion: 1,
      masterKey: key,
    });
    const grants = createCredentialGrantService(createSqliteCredentialGrantStore({
      database,
      vault: store,
      companyId: "company-a",
      masterKey: key,
    }));

    await expect(grants.request({
      workerSessionId: "session-a",
      attemptId: "attempt-a",
      taskId: "task-a",
      projectId: "project-a",
      slotId: "a".repeat(32),
      credentials: [{ name: "GIT_TOKEN", purpose: "git", version: 2 }],
    })).resolves.toEqual([{
      name: "GIT_TOKEN",
      value: "fixture-vault-value-v2",
      version: 2,
    }]);
    await store.revoke({
      companyId: "company-a",
      projectId: "project-a",
      name: "GIT_TOKEN",
      version: 2,
    });
    await expect(grants.request({
      workerSessionId: "session-a",
      attemptId: "attempt-a",
      taskId: "task-a",
      projectId: "project-a",
      slotId: "a".repeat(32),
      credentials: [{ name: "GIT_TOKEN", purpose: "git", version: 2 }],
    })).rejects.toMatchObject({ code: "credential_unavailable" });
    const audit = database.queryAll("SELECT id, purpose, version, action FROM gateway_credential_audit");
    expect(audit.every((row) => /^[a-f0-9]{32}$/u.test(String(row.id)))).toBe(true);
    expect(audit).toContainEqual(expect.objectContaining({ purpose: "git", version: 2, action: "granted" }));
    expect(audit).toContainEqual(expect.objectContaining({ purpose: "git", version: null, action: "denied" }));
    expect(JSON.stringify(audit)).not.toContain("fixture-vault-value");
    database.close();
  });

  it("revokes only the released task binding and Worker sessions idempotently", async () => {
    const { database, key, store } = await fixture();
    for (const taskId of ["task-a", "task-b"]) {
      await saveTaskCredentialAssignment(database, {
        workerSessionId: `session-${taskId}`,
        attemptId: `attempt-${taskId}`,
        taskId,
        projectId: "project-a",
        slotId: taskId === "task-a" ? "a".repeat(32) : "b".repeat(32),
        pluginCredentialScopes: [{ name: "GIT_TOKEN", purpose: "git" }],
        credentialRequirements: [{ name: "GIT_TOKEN", purpose: "git", version: 1 }],
      });
    }
    database.execute(`
      INSERT INTO gateway_worker_sessions (
        token_hash, worker_session_id, attempt_id, task_id, project_id, slot_id,
        created_at, expires_at, revoked_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
    `, "1".repeat(64), "2".repeat(32), "3".repeat(32), deriveGatewayPersistenceId("task", "task-a"),
    "4".repeat(32), "a".repeat(32), "2026-11-02T00:00:00.000Z", "2026-11-02T01:00:00.000Z");
    database.execute(`
      INSERT INTO gateway_worker_sessions (
        token_hash, worker_session_id, attempt_id, task_id, project_id, slot_id,
        created_at, expires_at, revoked_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
    `, "5".repeat(64), "6".repeat(32), "7".repeat(32), deriveGatewayPersistenceId("task", "task-b"),
    "8".repeat(32), "b".repeat(32), "2026-11-02T00:00:00.000Z", "2026-11-02T01:00:00.000Z");

    revokeTaskCredentialAssignment(database, { taskId: "task-a", now: new Date("2026-11-02T00:30:00.000Z") });
    revokeTaskCredentialAssignment(database, { taskId: "task-a", now: new Date("2026-11-02T00:40:00.000Z") });

    expect(database.queryOne(`
      SELECT revoked_at FROM gateway_task_credential_assignments WHERE worker_session_id = ?
    `, deriveGatewayPersistenceId("worker-session", "session-task-a")))
      .toMatchObject({ revoked_at: "2026-11-02T00:30:00.000Z" });
    expect(database.queryOne(`
      SELECT revoked_at FROM gateway_task_credential_assignments WHERE worker_session_id = ?
    `, deriveGatewayPersistenceId("worker-session", "session-task-b")))
      .toMatchObject({ revoked_at: null });
    expect(database.queryOne("SELECT revoked_at FROM gateway_worker_sessions WHERE token_hash = ?", "1".repeat(64)))
      .toMatchObject({ revoked_at: "2026-11-02T00:30:00.000Z" });
    expect(database.queryOne("SELECT revoked_at FROM gateway_worker_sessions WHERE token_hash = ?", "5".repeat(64)))
      .toMatchObject({ revoked_at: null });
    database.close();
  });
});
