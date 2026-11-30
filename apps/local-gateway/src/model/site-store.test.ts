import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openGatewayDatabase, type GatewayDatabase } from "../persistence/sqlite";
import { createCredentialEncryptionKey } from "../vault/crypto";
import { createSqliteVaultStore } from "../vault/store";
import { createSqliteModelSiteStore } from "./site-store";

const roots: string[] = [];
const now = () => new Date("2026-11-02T08:00:00.000Z");

async function fixture(bindingHaGroup: string | null = "a".repeat(32)) {
  const root = await mkdtemp(join(tmpdir(), "humanthread-model-sites-"));
  roots.push(root);
  const database = await openGatewayDatabase({ path: join(root, "gateway.db"), mode: "single" });
  return {
    root,
    database,
    store: createSqliteModelSiteStore({
      database,
      vault: createSqliteVaultStore(database),
      masterKey: createCredentialEncryptionKey("fixture-model-site-key-material-32"),
      scope: {
        companyId: "company-a",
        haGroupId: "a".repeat(32),
        nodeId: "b".repeat(32),
      },
      resolveProjectHaGroup: async (projectId) => projectId === "project-a" ? bindingHaGroup : null,
      now,
    }),
  };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("SQLite model site store", () => {
  it("creates a project-scoped site and route while encrypting the upstream key in the Vault", async () => {
    const { database, store } = await fixture();
    const created = await store.create({
      projectId: "project-a",
      name: "Primary OpenAI",
      provider: "openai",
      protocol: "openai_responses",
      endpoint: "https://provider.internal/v1/",
      credentialName: "MODEL_API_KEY",
      apiKey: "fixture-upstream-key",
      models: [{ model: "gpt-5.2", displayName: "GPT 5.2" }],
      timeoutMs: 60_000,
      maxRetries: 2,
      maxConcurrency: 8,
      priority: 10,
      actorUserId: "user-a",
    });

    expect(created).toMatchObject({
      projectId: "project-a",
      name: "Primary OpenAI",
      status: "enabled",
      health: "unknown",
      configVersion: 1,
      revision: 1,
      credentialVersion: 1,
      routes: [expect.objectContaining({ model: "gpt-5.2", routeVersion: 1 })],
    });
    expect((await store.list({ projectId: "project-a" }))[0]).toMatchObject({
      projectId: "project-a",
      siteId: created.siteId,
    });
    expect(JSON.stringify(database.queryAll("SELECT * FROM gateway_model_sites")))
      .not.toContain("fixture-upstream-key");
    expect(JSON.stringify(database.queryAll("SELECT * FROM gateway_environment_credentials")))
      .not.toContain("fixture-upstream-key");
    expect(await store.secretForRoute({
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      projectId: "project-a",
      siteId: created.siteId,
      routeId: created.routes[0]!.routeId,
      routeVersion: 1,
      provider: "openai",
      model: "gpt-5.2",
    })).toMatchObject({ value: "fixture-upstream-key", version: 1 });
  });

  it("fails closed when the project has no matching active HA group binding", async () => {
    const unbound = await fixture(null);
    await expect(unbound.store.create(siteInput())).rejects.toMatchObject({
      code: "model_site_project_not_bound",
    });
    expect(unbound.database.queryAll("SELECT * FROM gateway_model_sites")).toHaveLength(0);
    expect(unbound.database.queryAll("SELECT * FROM gateway_environment_credentials")).toHaveLength(0);
    unbound.database.close();

    const wrongGroup = await fixture("c".repeat(32));
    await expect(wrongGroup.store.create(siteInput())).rejects.toMatchObject({
      code: "model_site_project_binding_mismatch",
    });
    wrongGroup.database.close();
  });

  it("rejects cross-project and stale-route secret access", async () => {
    const { database, store } = await fixture();
    const site = await store.create(siteInput());
    const route = site.routes[0]!;
    await expect(store.secretForRoute(routeScope(site.siteId, route.routeId, {
      projectId: "project-b",
    }))).rejects.toMatchObject({ code: "model_route_scope_mismatch" });
    await expect(store.secretForRoute(routeScope(site.siteId, route.routeId, {
      routeVersion: 2,
    }))).rejects.toMatchObject({ code: "model_route_scope_mismatch" });
    database.close();
  });

  it("rotates the Vault key and flips existing route versions atomically", async () => {
    const { database, store } = await fixture();
    const site = await store.create(siteInput());
    const rotated = await store.rotateCredential({
      siteId: site.siteId,
      projectId: "project-a",
      expectedRevision: 1,
      apiKey: "fixture-rotated-key",
      actorUserId: "user-a",
    });

    expect(rotated).toMatchObject({ credentialVersion: 2, revision: 2 });
    expect(rotated.audit).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "created", configVersion: 1 }),
      expect.objectContaining({ action: "rotated", configVersion: 2 }),
    ]));
    expect(JSON.stringify(rotated.audit)).not.toMatch(/fixture-upstream-key|apiKey|authorization|ciphertext|encrypted/iu);
    expect(rotated.routes[0]!.routeVersion).toBe(2);
    await expect(store.secretForRoute(routeScope(site.siteId, site.routes[0]!.routeId)))
      .rejects.toMatchObject({ code: "model_route_scope_mismatch" });
    expect(await store.secretForRoute(routeScope(site.siteId, rotated.routes[0]!.routeId, {
      routeVersion: 2,
    }))).toMatchObject({ value: "fixture-rotated-key" });
    database.close();
  });

  it("uses optimistic revisions for edits, disable, and soft delete", async () => {
    const { database, store } = await fixture();
    const site = await store.create(siteInput());
    const updated = await store.update({
      siteId: site.siteId,
      projectId: "project-a",
      expectedRevision: 1,
      name: "Primary Updated",
      models: [{ model: "gpt-5.2", displayName: "GPT 5.2" }, { model: "gpt-5.2-mini", displayName: "GPT Mini" }],
      timeoutMs: 30_000,
      maxRetries: 1,
      maxConcurrency: 4,
      priority: 5,
      actorUserId: "user-a",
    });
    expect(updated).toMatchObject({ revision: 2, configVersion: 2, name: "Primary Updated" });
    await expect(store.update({
      siteId: site.siteId,
      projectId: "project-a",
      expectedRevision: 1,
      name: "Stale",
      models: [{ model: "gpt-5.2", displayName: "GPT 5.2" }],
      timeoutMs: 30_000,
      maxRetries: 1,
      maxConcurrency: 4,
      priority: 5,
      actorUserId: "user-a",
    })).rejects.toMatchObject({ code: "model_site_version_conflict" });

    const disabled = await store.setEnabled({
      siteId: site.siteId,
      projectId: "project-a",
      expectedRevision: 2,
      enabled: false,
      actorUserId: "user-a",
    });
    expect(disabled).toMatchObject({ status: "disabled", revision: 3 });
    const deleted = await store.softDelete({
      siteId: site.siteId,
      projectId: "project-a",
      expectedRevision: 3,
      actorUserId: "user-a",
    });
    expect(deleted).toMatchObject({ status: "deleted", revision: 4 });
    expect(await store.list({ projectId: "project-a" })).toEqual([]);
    database.close();
  });

  it("records redacted probe history and only exposes a management projection", async () => {
    const { database, store } = await fixture();
    const site = await store.create(siteInput());
    await store.recordProbe({
      siteId: site.siteId,
      projectId: "project-a",
      configVersion: 1,
      outcome: "authentication_failed",
      httpStatus: 401,
      latencyMs: 84,
      errorCode: "upstream_authentication_failed",
    });
    const listed = await store.list({ projectId: "project-a" });
    expect(listed[0]).toMatchObject({
      health: "unavailable",
      latestProbe: {
        outcome: "authentication_failed",
        httpStatus: 401,
        latencyMs: 84,
        errorCode: "upstream_authentication_failed",
      },
    });
    expect(JSON.stringify(listed)).not.toContain("fixture-upstream-key");
    expect(JSON.stringify(listed)).not.toMatch(/apiKey|authorization|ciphertext|encrypted/iu);
    database.close();
  });

  it("reuses an orphan credential name after the previous site was deleted", async () => {
    const { store } = await fixture();
    const first = await store.create(siteInput());
    await store.softDelete({
      projectId: "project-a",
      siteId: first.siteId,
      expectedRevision: 1,
      actorUserId: "user-a",
    });
    const second = await store.create({ ...siteInput(), name: "Second OpenAI", apiKey: "second-upstream-key" });
    expect(second.credentialVersion).toBe(2);
    expect((await store.list({ projectId: "project-a" })).map((site) => site.siteId)).toEqual([second.siteId]);
  });

  it("refuses to overwrite a credential name that an active site still uses", async () => {
    const { store } = await fixture();
    await store.create(siteInput());
    await expect(store.create({ ...siteInput(), name: "Duplicate credential" }))
      .rejects.toMatchObject({ code: "model_site_credential_in_use" });
  });
});

function siteInput() {
  return {
    projectId: "project-a",
    name: "Primary OpenAI",
    provider: "openai",
    protocol: "openai_responses" as const,
    endpoint: "https://provider.internal/v1/",
    credentialName: "MODEL_API_KEY",
    apiKey: "fixture-upstream-key",
    models: [{ model: "gpt-5.2", displayName: "GPT 5.2" }],
    timeoutMs: 60_000,
    maxRetries: 2,
    maxConcurrency: 8,
    priority: 10,
    actorUserId: "user-a",
  };
}

function routeScope(siteId: string, routeId: string, overrides: Record<string, unknown> = {}) {
  return {
    companyId: "company-a",
    haGroupId: "a".repeat(32),
    projectId: "project-a",
    siteId,
    routeId,
    routeVersion: 1,
    provider: "openai",
    model: "gpt-5.2",
    ...overrides,
  };
}
