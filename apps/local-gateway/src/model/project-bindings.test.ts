import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openGatewayDatabase, type GatewayDatabase } from "../persistence/sqlite";
import { createSqliteProjectBindingStore } from "./project-bindings";

const roots: string[] = [];
const scope = {
  companyId: "company-a",
  haGroupId: "a".repeat(32),
  nodeId: "b".repeat(32),
};
const now = () => new Date("2026-11-02T09:00:00.000Z");

async function fixture(): Promise<{ database: GatewayDatabase; store: ReturnType<typeof createSqliteProjectBindingStore> }> {
  const root = await mkdtemp(join(tmpdir(), "humanthread-project-bindings-"));
  roots.push(root);
  const database = await openGatewayDatabase({ path: join(root, "gateway.db"), mode: "single" });
  return { database, store: createSqliteProjectBindingStore({ database, scope, now }) };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("local gateway project bindings", () => {
  it("stores only projects explicitly reported for this company and HA group", async () => {
    const { database, store } = await fixture();
    await store.replace({
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      projects: [
        { projectId: "project-a", name: "交付平台", credentialRequirements: requirements("DATABASE_URL") },
        { projectId: "project-b", name: "内容平台", credentialRequirements: [] },
      ],
    });

    expect(await store.list()).toEqual([
      {
        projectId: "project-a",
        name: "交付平台",
        configVersion: 1,
        credentialRequirements: requirements("DATABASE_URL"),
      },
      { projectId: "project-b", name: "内容平台", configVersion: 1, credentialRequirements: [] },
    ]);
    expect(await store.resolveHaGroup("project-a")).toBe("a".repeat(32));
    expect(await store.resolveHaGroup("project-outside")).toBeNull();
    const rows = database.queryAll("SELECT * FROM gateway_project_bindings");
    expect(JSON.stringify(rows)).not.toMatch(/secret|token|password/iu);
    expect(rows[0]).toMatchObject({ credential_requirements_json: expect.any(String) });
    expect(rows[0]).toMatchObject({
      company_digest: expect.stringMatching(/^[a-f0-9]{32}$/u),
      ha_group_digest: expect.stringMatching(/^[a-f0-9]{32}$/u),
      project_digest: expect.stringMatching(/^[a-f0-9]{32}$/u),
      status: "active",
    });
    database.close();
  });

  it("replaces stale project membership and revokes projects no longer bound", async () => {
    const { database, store } = await fixture();
    await store.replace({
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      projects: [{ projectId: "project-a", name: "交付平台", credentialRequirements: requirements("DATABASE_URL") }],
    });
    await store.replace({
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      projects: [{ projectId: "project-b", name: "内容平台", credentialRequirements: requirements("GIT_TOKEN") }],
    });

    expect(await store.list()).toEqual([
      {
        projectId: "project-b",
        name: "内容平台",
        configVersion: 1,
        credentialRequirements: requirements("GIT_TOKEN"),
      },
    ]);
    expect(await store.resolveHaGroup("project-a")).toBeNull();
    database.close();
  });

  it("rejects cross-company and cross-HA membership updates without changing local bindings", async () => {
    const { database, store } = await fixture();
    await store.replace({
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      projects: [{ projectId: "project-a", name: "交付平台", credentialRequirements: requirements("DATABASE_URL") }],
    });

    await expect(store.replace({
      companyId: "company-b",
      haGroupId: "a".repeat(32),
      projects: [{ projectId: "project-b", name: "外部项目", credentialRequirements: requirements("DATABASE_URL") }],
    })).rejects.toMatchObject({ code: "gateway_project_scope_mismatch" });
    await expect(store.replace({
      companyId: "company-a",
      haGroupId: "c".repeat(32),
      projects: [{ projectId: "project-b", name: "外部项目", credentialRequirements: requirements("DATABASE_URL") }],
    })).rejects.toMatchObject({ code: "gateway_project_scope_mismatch" });

    expect(await store.list()).toEqual([
      {
        projectId: "project-a",
        name: "交付平台",
        configVersion: 1,
        credentialRequirements: requirements("DATABASE_URL"),
      },
    ]);
    database.close();
  });
});

function requirements(name: string) {
  return [{
    name,
    purpose: name === "GIT_TOKEN" ? "git" as const : "database" as const,
    executionTargets: ["worker"] as const,
    status: "missing" as const,
    revision: 2,
    sourceType: "humanthread" as const,
    reference: name,
  }];
}
