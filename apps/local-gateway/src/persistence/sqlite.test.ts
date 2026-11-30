import { mkdtemp, readFile, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";

import { loadOrCreateMasterKey, openGatewayDatabase } from "./sqlite";
import { createSqliteBudgetLedger } from "../model/budget-ledger";
import { createSqliteTemporaryKeyStore, issueTaskModelKey } from "../model/temporary-key";
import { gatewayMigrations } from "./migrations";
import { saveTaskCredentialAssignment } from "../vault/grants";

const paths: string[] = [];
const LATEST_MIGRATION_VERSIONS = gatewayMigrations.map((migration) => migration.version);

async function databasePath() {
  const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-"));
  paths.push(root);
  return join(root, "gateway.db");
}

afterEach(async () => {
  await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("local gateway SQLite persistence", () => {
  it("uses WAL and preserves device identity across reopen", async () => {
    const path = await databasePath();
    const first = await openGatewayDatabase({ path, mode: "single" });
    first.setIdentity({
      nodeId: "a".repeat(32),
      publicKey: "fixture-public-key",
      encryptedPrivateKey: "fixture-ciphertext",
    });
    expect(first.pragma("journal_mode")).toBe("wal");
    expect(first.pragma("foreign_keys")).toBe(1);
    first.close();

    const second = await openGatewayDatabase({ path, mode: "single" });
    expect(second.getIdentity()).toMatchObject({
      nodeId: "a".repeat(32),
      publicKey: "fixture-public-key",
      encryptedPrivateKey: "fixture-ciphertext",
    });
    expect(second.pragma("journal_mode")).toBe("wal");
    second.close();
  });

  it("persists non-secret platform registration metadata and its next sequence", async () => {
    const path = await databasePath();
    const first = await openGatewayDatabase({ path, mode: "single" });
    first.setMeta("platform.nodeId", "b".repeat(32));
    first.setMeta("platform.lastSequence", "7");
    expect(first.getMeta("platform.nodeId")).toBe("b".repeat(32));
    first.close();

    const second = await openGatewayDatabase({ path, mode: "single" });
    expect(second.getMeta("platform.lastSequence")).toBe("7");
    second.setMeta("platform.lastSequence", "8");
    expect(second.getMeta("platform.lastSequence")).toBe("8");
    second.close();
  });

  it("creates the private data directory and database with owner-only permissions", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-mode-"));
    paths.push(root);
    const path = join(root, "private", "gateway.db");
    const db = await openGatewayDatabase({ path, mode: "single", dataDir: join(root, "private") });
    db.close();

    if (process.platform !== "win32") {
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      expect((await stat(join(root, "private"))).mode & 0o777).toBe(0o700);
    }
  });

  it("runs ordered migrations exactly once", async () => {
    const path = await databasePath();
    const first = await openGatewayDatabase({ path, mode: "single" });
    expect(first.migrationVersions()).toEqual(LATEST_MIGRATION_VERSIONS);
    expect(first.pragma("user_version")).toBe(LATEST_MIGRATION_VERSIONS.at(-1));
    first.close();

    const second = await openGatewayDatabase({ path, mode: "single" });
    expect(second.migrationVersions()).toEqual(LATEST_MIGRATION_VERSIONS);
    second.close();
  });

  it("upgrades an existing project binding to empty credential requirements", async () => {
    const path = await databasePath();
    const legacy = await openGatewayDatabase({ path, mode: "single" });
    legacy.execute(`
      INSERT INTO gateway_project_bindings (
        binding_id, company_digest, ha_group_digest, project_digest, project_ref,
        project_name, status, config_version, observed_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'active', 1, ?, ?)
    `, "a".repeat(32), "b".repeat(32), "c".repeat(32), "d".repeat(32),
    "project-legacy", "旧项目", "2026-11-01T00:00:00.000Z", "2026-11-01T00:00:00.000Z");
    legacy.close();

    const upgraded = await openGatewayDatabase({ path, mode: "single" });
    expect(upgraded.queryOne(`
      SELECT project_ref, credential_requirements_json
      FROM gateway_project_bindings WHERE binding_id = ?
    `, "a".repeat(32))).toEqual({
      project_ref: "project-legacy",
      credential_requirements_json: "[]",
    });
    upgraded.close();
  });

  it("upgrades legacy task assignments to empty exact credential requirements", async () => {
    const path = await databasePath();
    const legacy = new DatabaseSync(path);
    legacy.exec("CREATE TABLE gateway_schema_migrations (version INTEGER NOT NULL PRIMARY KEY, applied_at TEXT NOT NULL) STRICT");
    for (const migration of gatewayMigrations.slice(0, 12)) {
      legacy.exec(migration.sql);
      legacy.prepare("INSERT INTO gateway_schema_migrations (version, applied_at) VALUES (?, ?)")
        .run(migration.version, new Date().toISOString());
    }
    legacy.prepare(`
      INSERT INTO gateway_task_credential_assignments (
        worker_session_id, attempt_id, task_id, project_id, slot_id,
        credential_names, created_at, revoked_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
    `).run(
      "a".repeat(32),
      "b".repeat(32),
      "c".repeat(32),
      "d".repeat(32),
      "e".repeat(32),
      JSON.stringify(["GIT_TOKEN"]),
      "2026-11-01T00:00:00.000Z",
    );
    legacy.exec("PRAGMA user_version = 12");
    legacy.close();

    const upgraded = await openGatewayDatabase({ path, mode: "single" });
    expect(upgraded.queryOne(`
      SELECT credential_requirements_json
      FROM gateway_task_credential_assignments WHERE worker_session_id = ?
    `, "a".repeat(32))).toEqual({ credential_requirements_json: "[]" });
    upgraded.close();
  });

  it("upgrades a v9 database without deleting existing gateway data and adds the model site authority tables", async () => {
    const path = await databasePath();
    const legacy = new DatabaseSync(path);
    legacy.exec("CREATE TABLE gateway_schema_migrations (version INTEGER NOT NULL PRIMARY KEY, applied_at TEXT NOT NULL) STRICT");
    for (const migration of gatewayMigrations.slice(0, 9)) {
      legacy.exec(migration.sql);
      legacy.prepare("INSERT INTO gateway_schema_migrations (version, applied_at) VALUES (?, ?)")
        .run(migration.version, new Date().toISOString());
    }
    const createdAt = "2026-11-02T00:00:00.000Z";
    legacy.prepare(`
      INSERT INTO gateway_task_model_keys (
        key_hash, task_id, company_id, gateway_id, project_id,
        route_version, provider, expires_with_task, created_at, revoked_at
      ) VALUES (?, 'task-a', 'company-a', 'gateway-a', 'project-a', 7, 'openai', 1, ?, NULL)
    `).run("a".repeat(64), createdAt);
    legacy.exec("PRAGMA user_version = 9");
    legacy.close();

    const upgraded = await openGatewayDatabase({ path, mode: "single" });
    expect(upgraded.migrationVersions()).toEqual(LATEST_MIGRATION_VERSIONS);
    expect(upgraded.pragma("user_version")).toBe(LATEST_MIGRATION_VERSIONS.at(-1));
    expect(upgraded.queryAll("PRAGMA table_info(gateway_worker_slots)").map((column) => column.name))
      .toEqual(expect.arrayContaining(["image_reference", "image_digest", "image_version_id"]));
    expect(upgraded.queryOne(`
      SELECT task_id, project_id, route_version, provider
      FROM gateway_task_model_keys WHERE key_hash = ?
    `, "a".repeat(64))).toEqual({
      task_id: "task-a",
      project_id: "project-a",
      route_version: 7,
      provider: "openai",
    });
    for (const table of [
      "gateway_model_sites",
      "gateway_model_site_models",
      "gateway_model_routes",
      "gateway_model_site_probes",
      "gateway_model_site_audit",
    ]) {
      expect(upgraded.queryOne(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
        table,
      )).toEqual({ name: table });
    }
    expect(upgraded.queryAll("PRAGMA table_info(gateway_task_model_keys)").map((row) => row.name))
      .toEqual(expect.arrayContaining(["ha_group_id", "node_id", "site_id", "route_id", "model"]));
    upgraded.close();
  });

  it("upgrades a U2 database without deleting the device identity", async () => {
    const path = await databasePath();
    const legacy = new DatabaseSync(path);
    legacy.exec("CREATE TABLE gateway_schema_migrations (version INTEGER NOT NULL PRIMARY KEY, applied_at TEXT NOT NULL) STRICT");
    legacy.exec(gatewayMigrations[0]!.sql);
    legacy.prepare("INSERT INTO gateway_schema_migrations (version, applied_at) VALUES (1, ?)").run(new Date().toISOString());
    legacy.prepare(`
      INSERT INTO gateway_identity (node_id, public_key, encrypted_private_key, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `).run("a".repeat(32), "fixture-public-key", "fixture-ciphertext", new Date().toISOString(), new Date().toISOString());
    legacy.exec("PRAGMA user_version = 1");
    legacy.close();

    const upgraded = await openGatewayDatabase({ path, mode: "single" });
    expect(upgraded.migrationVersions()).toEqual(LATEST_MIGRATION_VERSIONS);
    expect(upgraded.getIdentity()).toMatchObject({ nodeId: "a".repeat(32) });
    upgraded.close();
  });

  it("upgrades a U4 database without deleting model keys, budgets, or usage", async () => {
    const path = await databasePath();
    const legacy = new DatabaseSync(path);
    legacy.exec("CREATE TABLE gateway_schema_migrations (version INTEGER NOT NULL PRIMARY KEY, applied_at TEXT NOT NULL) STRICT");
    legacy.exec(gatewayMigrations[0]!.sql);
    legacy.exec(gatewayMigrations[1]!.sql);
    legacy.prepare("INSERT INTO gateway_schema_migrations (version, applied_at) VALUES (1, ?)").run(new Date().toISOString());
    legacy.prepare("INSERT INTO gateway_schema_migrations (version, applied_at) VALUES (2, ?)").run(new Date().toISOString());
    legacy.prepare(`
      INSERT INTO gateway_task_budgets (task_id, budget_version, limit_micro_usd, updated_at)
      VALUES (?, 1, 10000, ?)
    `).run("fixture-task", new Date().toISOString());
    legacy.exec("PRAGMA user_version = 2");
    legacy.close();

    const upgraded = await openGatewayDatabase({ path, mode: "single" });
    expect(upgraded.migrationVersions()).toEqual(LATEST_MIGRATION_VERSIONS);
    expect(upgraded.queryOne("SELECT limit_micro_usd FROM gateway_task_budgets WHERE task_id = ?", "fixture-task"))
      .toMatchObject({ limit_micro_usd: 10_000 });
    upgraded.close();
  });

  it("upgrades a U5 database by expiring legacy worker sessions and retiring unkeyed value fingerprints", async () => {
    const path = await databasePath();
    const legacy = new DatabaseSync(path);
    legacy.exec("CREATE TABLE gateway_schema_migrations (version INTEGER NOT NULL PRIMARY KEY, applied_at TEXT NOT NULL) STRICT");
    for (const [index, version] of [1, 2, 3].entries()) {
      legacy.exec(gatewayMigrations[index]!.sql);
      legacy.prepare("INSERT INTO gateway_schema_migrations (version, applied_at) VALUES (?, ?)")
        .run(version, new Date().toISOString());
    }
    const createdAt = "2026-10-29T00:00:00.000Z";
    legacy.prepare(`
      INSERT INTO gateway_worker_sessions (
        token_hash, worker_session_id, attempt_id, task_id, project_id, slot_id,
        created_at, revoked_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
    `).run(
      "a".repeat(64),
      "b".repeat(32),
      "c".repeat(32),
      "d".repeat(32),
      "e".repeat(32),
      "f".repeat(32),
      createdAt,
    );
    legacy.prepare(`
      INSERT INTO gateway_environment_credentials (
        scope_digest, version, name, purpose, status, algorithm, key_version,
        nonce, tag, ciphertext, value_fingerprint, created_at, updated_at, revoked_at
      ) VALUES (?, 1, 'GIT_TOKEN', 'git', 'configured', 'aes-256-gcm', 1,
        'fixture-nonce', 'fixture-tag', 'fixture-ciphertext', ?, ?, ?, NULL)
    `).run("1".repeat(64), `sha256:${"2".repeat(64)}`, createdAt, createdAt);
    legacy.exec("PRAGMA user_version = 3");
    legacy.close();

    const upgraded = await openGatewayDatabase({ path, mode: "single" });
    expect(upgraded.migrationVersions()).toEqual(LATEST_MIGRATION_VERSIONS);
    expect(upgraded.queryOne("SELECT expires_at FROM gateway_worker_sessions"))
      .toEqual({ expires_at: "1970-01-01T00:00:00.000Z" });
    expect(upgraded.queryOne("SELECT value_fingerprint FROM gateway_environment_credentials"))
      .toEqual({ value_fingerprint: `retired:${"0".repeat(63)}` });
    upgraded.close();
  });

  it("upgrades a U5 database without losing credentials and adds the U6 worker tables", async () => {
    const path = await databasePath();
    const legacy = new DatabaseSync(path);
    legacy.exec("CREATE TABLE gateway_schema_migrations (version INTEGER NOT NULL PRIMARY KEY, applied_at TEXT NOT NULL) STRICT");
    for (const [index, version] of [1, 2, 3, 4].entries()) {
      legacy.exec(gatewayMigrations[index]!.sql);
      legacy.prepare("INSERT INTO gateway_schema_migrations (version, applied_at) VALUES (?, ?)")
        .run(version, new Date().toISOString());
    }
    const createdAt = "2026-10-29T00:00:00.000Z";
    legacy.prepare(`
      INSERT INTO gateway_environment_credentials (
        scope_digest, version, name, purpose, status, algorithm, key_version,
        nonce, tag, ciphertext, value_fingerprint, created_at, updated_at, revoked_at
      ) VALUES (?, 1, 'GIT_TOKEN', 'git', 'configured', 'aes-256-gcm', 1,
        'fixture-nonce', 'fixture-tag', 'fixture-ciphertext', ?, ?, ?, NULL)
    `).run("1".repeat(64), `hmacv1:${"2".repeat(64)}`, createdAt, createdAt);
    legacy.exec("PRAGMA user_version = 4");
    legacy.close();

    const upgraded = await openGatewayDatabase({ path, mode: "single" });
    expect(upgraded.migrationVersions()).toEqual(LATEST_MIGRATION_VERSIONS);
    expect(upgraded.pragma("user_version")).toBe(LATEST_MIGRATION_VERSIONS.at(-1));
    expect(upgraded.queryOne(`
      SELECT name, ciphertext, value_fingerprint
      FROM gateway_environment_credentials
    `)).toEqual({
      name: "GIT_TOKEN",
      ciphertext: "fixture-ciphertext",
      value_fingerprint: `hmacv1:${"2".repeat(64)}`,
    });
    for (const table of [
      "gateway_worker_slots",
      "gateway_worker_capacity",
      "gateway_worker_tasks",
      "gateway_worker_execution_assignments",
      "gateway_worker_execution_reports",
      "gateway_management_settings_audit",
      "gateway_management_launch_tickets",
      "gateway_management_sessions",
      "gateway_project_bindings",
    ]) {
      expect(upgraded.queryOne("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", table))
        .toEqual({ name: table });
    }
    upgraded.close();
  });

  it("rejects duplicate node identity and malformed identity material", async () => {
    const path = await databasePath();
    const db = await openGatewayDatabase({ path, mode: "single" });
    db.setIdentity({
      nodeId: "a".repeat(32),
      publicKey: "fixture-public-key",
      encryptedPrivateKey: "fixture-ciphertext",
    });
    expect(() => db.setIdentity({
      nodeId: "b".repeat(32),
      publicKey: "other-public-key",
      encryptedPrivateKey: "other-ciphertext",
    })).toThrow(/identity/u);
    expect(() => db.setIdentity({
      nodeId: "not-md5",
      publicKey: "fixture-public-key",
      encryptedPrivateKey: "fixture-ciphertext",
    })).toThrow(/node ID/u);
    db.close();
  });

  it("recovers a committed identity after an unclean close", async () => {
    const path = await databasePath();
    const first = await openGatewayDatabase({ path, mode: "single" });
    first.setIdentity({
      nodeId: "c".repeat(32),
      publicKey: "fixture-public-key",
      encryptedPrivateKey: "fixture-ciphertext",
    });
    first.close({ checkpoint: false });

    const second = await openGatewayDatabase({ path, mode: "single" });
    expect(second.getIdentity()?.nodeId).toBe("c".repeat(32));
    second.close();
    expect((await readFile(path)).byteLength).toBeGreaterThan(0);
  });

  it("refuses HA and shared-network database modes", async () => {
    const path = await databasePath();
    await expect(openGatewayDatabase({ path, mode: "ha" } as never)).rejects.toThrow(/single/u);
  });

  it("stores only fixed-width lowercase MD5 identifiers in gateway credential relations", async () => {
    const path = await databasePath();
    const db = await openGatewayDatabase({ path, mode: "single" });
    const assignment = await saveTaskCredentialAssignment(db, {
      workerSessionId: "worker-session-a",
      attemptId: "attempt-a",
      taskId: "task-a",
      projectId: "project-a",
      slotId: "a".repeat(32),
      credentialRequirements: [{ name: "GIT_TOKEN", purpose: "git", version: 1 }],
      pluginCredentialScopes: [{ name: "GIT_TOKEN", purpose: "git" }],
    });
    const row = db.queryOne(`
      SELECT worker_session_id, attempt_id, task_id, project_id, slot_id
      FROM gateway_task_credential_assignments
    `);
    expect(row).toEqual({
      worker_session_id: expect.stringMatching(/^[a-f0-9]{32}$/u),
      attempt_id: expect.stringMatching(/^[a-f0-9]{32}$/u),
      task_id: expect.stringMatching(/^[a-f0-9]{32}$/u),
      project_id: expect.stringMatching(/^[a-f0-9]{32}$/u),
      slot_id: "a".repeat(32),
    });
    expect(JSON.stringify(row)).not.toContain("worker-session-a");
    expect(JSON.stringify(row)).not.toContain("attempt-a");
    expect(JSON.stringify(row)).not.toContain("task-a");
    expect(JSON.stringify(row)).not.toContain("project-a");
    expect(db.queryOne(`
      SELECT worker_session_ref, attempt_ref, task_ref, project_ref
      FROM gateway_credential_assignment_identities
    `)).toEqual({
      worker_session_ref: "worker-session-a",
      attempt_ref: "attempt-a",
      task_ref: "task-a",
      project_ref: "project-a",
    });
    expect(assignment).toMatchObject({
      workerSessionId: "worker-session-a",
      attemptId: "attempt-a",
      taskId: "task-a",
      projectId: "project-a",
    });
    db.close();
  });

  it("rejects raw, uppercase, and non-32-character identifiers in new credential tables", async () => {
    const path = await databasePath();
    const db = await openGatewayDatabase({ path, mode: "single" });
    const invalidValues = [
      "raw-id",
      "A".repeat(32),
      "a".repeat(31),
      "a".repeat(33),
    ];
    for (const invalid of invalidValues) {
      expect(() => db.execute(`
      INSERT INTO gateway_task_credential_assignments (
        worker_session_id, attempt_id, task_id, project_id, slot_id,
        credential_names, credential_requirements_json, created_at, revoked_at
      ) VALUES (?, ?, ?, ?, ?, '[]', '[]', ?, NULL)
      `, invalid, "b".repeat(32), "c".repeat(32), "d".repeat(32), "e".repeat(32), new Date().toISOString()))
        .toThrow();
      expect(() => db.execute(`
        INSERT INTO gateway_credential_audit (
          id, scope_digest, name, purpose, version, action, occurred_at
        ) VALUES (?, ?, 'GIT_TOKEN', 'git', 1, 'denied', ?)
      `, invalid, "f".repeat(64), new Date().toISOString())).toThrow();
    }
    db.close();
  });

  it("encrypts private identity material with a separate owner-only master key", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-key-"));
    paths.push(root);
    const first = await loadOrCreateMasterKey(root);
    const encrypted = first.encrypt("fixture-private-key-material");
    expect(encrypted).not.toContain("fixture-private-key-material");
    expect(first.decrypt(encrypted)).toBe("fixture-private-key-material");
    if (process.platform !== "win32") {
      expect((await stat(join(root, "master.key"))).mode & 0o777).toBe(0o600);
    }

    const second = await loadOrCreateMasterKey(root);
    expect(second.decrypt(encrypted)).toBe("fixture-private-key-material");
  });

  it("rejects tampered encrypted identity material", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-tamper-"));
    paths.push(root);
    const key = await loadOrCreateMasterKey(root);
    const encrypted = key.encrypt("fixture-private-key-material");
    const replacement = encrypted.endsWith("AA") ? "AQ" : "AA";
    expect(() => key.decrypt(`${encrypted.slice(0, -1)}${replacement}`)).toThrow();
  });

  it("refuses a symlinked data directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-symlink-"));
    paths.push(root);
    const target = join(root, "actual");
    const linked = join(root, "linked");
    await mkdtemp(join(root, "placeholder-"));
    await symlink(tmpdir(), target).catch(() => {});
    await symlink(tmpdir(), linked).catch(() => {});
    await expect(loadOrCreateMasterKey(linked)).rejects.toThrow(/real directory/u);
  });

  it("preserves temporary model keys and budget usage across a gateway restart", async () => {
    const path = await databasePath();
    const first = await openGatewayDatabase({ path, mode: "single" });
    const keys = createSqliteTemporaryKeyStore(first);
    const budgets = createSqliteBudgetLedger(first);
    const key = await issueTaskModelKey({
      taskId: "task-1",
      companyId: "company-1",
      gatewayId: "gateway-1",
      haGroupId: "a".repeat(32),
      nodeId: "b".repeat(32),
      projectId: "project-1",
      siteId: "c".repeat(32),
      routeId: "d".repeat(32),
      routeVersion: 1,
      provider: "openai",
      model: "gpt-5.2",
      expiresWithTask: true,
    }, keys);
    const persistedTaskId = (await keys.findActive(key.keyHash))!.taskId;
    await budgets.addBudget({ taskId: persistedTaskId, budgetVersion: 1, limitMicroUsd: 10_000 });
    const reservation = await budgets.reserve({
      taskId: persistedTaskId,
      requestId: "request-1",
      estimatedCostMicroUsd: 2_000,
      budgetVersion: 1,
    });
    await budgets.settle(reservation, {
      inputTokens: 100,
      outputTokens: 50,
      costMicroUsd: 1_500,
      measurement: "exact",
    });
    first.close();

    const second = await openGatewayDatabase({ path, mode: "single" });
    const persistedKey = await createSqliteTemporaryKeyStore(second).findActive(key.keyHash);
    expect(persistedKey).toMatchObject({ revokedAt: null });
    expect(persistedKey).toMatchObject({
      haGroupId: "a".repeat(32),
      nodeId: "b".repeat(32),
      siteId: "c".repeat(32),
      routeId: "d".repeat(32),
      model: "gpt-5.2",
    });
    expect(persistedKey?.taskId).toMatch(/^[a-f0-9]{64}$/u);
    expect(persistedKey?.projectId).toMatch(/^[a-f0-9]{64}$/u);
    expect(JSON.stringify(persistedKey)).not.toContain("task-1");
    expect(JSON.stringify(persistedKey)).not.toContain("project-1");
    expect(await createSqliteBudgetLedger(second).listUsage(persistedKey!.taskId)).toEqual([
      expect.objectContaining({ requestId: "request-1", costMicroUsd: 1_500, budgetVersion: 1 }),
    ]);
    expect(await createSqliteBudgetLedger(second).availableMicroUsd(persistedKey!.taskId)).toBe(8_500);
    second.close();
  });
});
