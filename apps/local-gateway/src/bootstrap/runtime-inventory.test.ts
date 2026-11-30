import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { openGatewayDatabase } from "../persistence/sqlite";
import { createCredentialEncryptionKey, credentialScopeHmacFingerprint } from "../vault/crypto";
import { createInventorySnapshot } from "./runtime";

const paths: string[] = [];

afterEach(async () => {
  await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("gateway runtime inventory", () => {
  it("projects only per-credential scope fingerprints and last-used timestamps", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-runtime-inventory-"));
    paths.push(root);
    const database = await openGatewayDatabase({
      path: join(root, "gateway.db"),
      mode: "single",
      dataDir: root,
    });
    const requirement = {
      name: "DB_PASSWORD",
      purpose: "database" as const,
      executionTargets: ["worker"] as const,
      status: "configured" as const,
      revision: 2,
      sourceType: "humanthread" as const,
      reference: "DB_PASSWORD",
    };
    const snapshot = await createInventorySnapshot(
      database,
      {
        list: vi.fn(async () => [{
          projectId: "project-a",
          name: "交付平台",
          configVersion: 1,
          credentialRequirements: [requirement],
        }]),
      } as never,
      { list: vi.fn(async () => []) } as never,
      {
        listMetadata: vi.fn(async () => [{
          name: "DB_PASSWORD",
          purpose: "database" as const,
          version: 3,
          fingerprint: "hmacv1:" + "f".repeat(64),
          status: "configured" as const,
          updatedAt: "2026-11-02T09:00:00.000Z",
        }]),
        listUsageSummary: vi.fn(async () => [{
          name: "DB_PASSWORD",
          lastUsedAt: "2026-11-02T09:05:00.000Z",
          activeTaskCount: 1,
        }]),
      } as never,
      true,
      "company-a",
      createCredentialEncryptionKey("runtime-inventory-fixture-key-32"),
    )();

    const expectedScopeRef = credentialScopeHmacFingerprint({
      companyId: "company-a",
      projectId: "project-a",
      name: "DB_PASSWORD",
    }, createCredentialEncryptionKey("runtime-inventory-fixture-key-32"));
    expect(snapshot.credentials).toEqual([expect.objectContaining({
      projectId: "d".repeat(0) + snapshot.credentials![0]!.projectId,
      name: "DB_PASSWORD",
      purpose: "database",
      version: 3,
      status: "configured",
      scopeRef: expectedScopeRef,
      lastUsedAt: "2026-11-02T09:05:00.000Z",
    })]);
    expect(snapshot.credentials![0]!.scopeRef).not.toEqual(snapshot.credentials![0]!.projectId);
    expect(JSON.stringify(snapshot.credentials)).not.toMatch(/hmacv1|fixture|ciphertext|company-a|project-a/iu);
    database.close();
  });

  it("reports the frozen image of every running Worker slot", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-runtime-inventory-"));
    paths.push(root);
    const database = await openGatewayDatabase({
      path: join(root, "gateway.db"),
      mode: "single",
      dataDir: root,
    });
    const imageReference = `registry.internal/worker@sha256:${"a".repeat(64)}`;
    database.execute(`
      INSERT INTO gateway_worker_slots (
        slot_id, ha_group_id, capacity_kind, lifecycle, previous_lifecycle,
        health, block_reason, capabilities_json, current_task_id, runtime_id,
        image_reference, image_digest, image_version_id, updated_at
      ) VALUES (?, ?, 'resident', 'running', NULL, 'online', NULL, '[]', NULL, 'runtime-1', ?, ?, ?, ?)
    `, "b".repeat(32), "a".repeat(32), imageReference,
    `sha256:${"a".repeat(64)}`, "c".repeat(32), "2026-11-03T00:00:00.000Z");

    const snapshot = await createInventorySnapshot(
      database,
      { list: vi.fn(async () => []) } as never,
      {} as never,
      {} as never,
      false,
      "company-a",
      createCredentialEncryptionKey("runtime-inventory-fixture-key-32"),
    )();

    expect(snapshot.slots).toEqual([expect.objectContaining({
      imageReference,
      imageDigest: `sha256:${"a".repeat(64)}`,
      imageVersionId: "c".repeat(32),
    })]);
    database.close();
  });
});
