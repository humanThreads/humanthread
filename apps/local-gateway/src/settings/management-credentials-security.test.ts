import { describe, expect, it, vi } from "vitest";

import type { ProjectBindingStore } from "../model/project-bindings";
import type { CredentialMetadata, CredentialAuditEntry, VaultStore } from "../vault/store";
import { VaultError } from "../vault/store";
import { handleManagementCredentialsRequest } from "./management-credentials";

const HA_GROUP_ID = "a".repeat(32);
const session = {
  userId: "user-a",
  companyId: "company-a",
  haGroupId: HA_GROUP_ID,
  nodeId: "b".repeat(32),
};
const metadata: CredentialMetadata = {
  name: "DB_PASSWORD",
  purpose: "database",
  version: 2,
  fingerprint: "hmacv1:" + "d".repeat(64),
  status: "configured",
  updatedAt: "2026-11-02T09:00:00.000Z",
};
const audit: CredentialAuditEntry[] = [{
  action: "granted",
  purpose: "database",
  version: 2,
  result: "succeeded",
  occurredAt: "2026-11-02T09:05:00.000Z",
  actorDigest: "c".repeat(32),
  taskDigest: "e".repeat(32),
}];

describe("management credential API security boundaries", () => {
  it("rejects every credential operation without an authenticated management session", async () => {
    const dependencies = { ...fixture(), session: null };
    const requests = [
      new Request("https://gateway.example/management/credentials?projectId=project-a"),
      new Request("https://gateway.example/management/credentials/DB_PASSWORD?projectId=project-a"),
      new Request("https://gateway.example/management/credentials/DB_PASSWORD/audit?projectId=project-a"),
      jsonRequest("/management/credentials", {
        projectId: "project-a",
        name: "DB_PASSWORD",
        purpose: "database",
        value: "fixture-db-password",
        expectedVersion: null,
      }),
      jsonRequest("/management/credentials/DB_PASSWORD", {
        projectId: "project-a",
        name: "DB_PASSWORD",
        purpose: "database",
        value: "fixture-db-password-v2",
        expectedVersion: 2,
      }, "PUT"),
      jsonRequest("/management/credentials/DB_PASSWORD/revoke", {
        projectId: "project-a",
        version: 2,
      }),
      jsonRequest("/management/credentials/DB_PASSWORD", { projectId: "project-a" }, "DELETE"),
    ];

    for (const request of requests) {
      const response = await handleManagementCredentialsRequest(request, dependencies);
      expect(response.status).toBe(401);
      await expect(response.json()).resolves.toEqual({
        ok: false,
        errorCode: "management_authentication_required",
      });
    }
  });

  it("fails closed when a project is unbound or bound to another HA group", async () => {
    const unbound = await handleManagementCredentialsRequest(
      new Request("https://gateway.example/management/credentials?projectId=project-unbound"),
      fixture(),
    );
    expect(unbound.status).toBe(403);
    await expect(unbound.json()).resolves.toMatchObject({ errorCode: "credential_project_not_bound" });

    const foreign = await handleManagementCredentialsRequest(
      new Request("https://gateway.example/management/credentials?projectId=project-foreign"),
      fixture(),
    );
    expect(foreign.status).toBe(403);
    await expect(foreign.json()).resolves.toMatchObject({ errorCode: "credential_project_binding_mismatch" });
  });

  it("returns redacted metadata, scope fingerprint, usage impact, and audit without any secret material", async () => {
    const dependencies = fixture();
    const list = await handleManagementCredentialsRequest(
      new Request("https://gateway.example/management/credentials?projectId=project-a"),
      dependencies,
    );
    expect(list.status).toBe(200);
    const listPayload = await list.json();
    expect(listPayload).toMatchObject({
      credentials: [{
        name: "DB_PASSWORD",
        purpose: "database",
        version: 2,
        status: "configured",
        scopeFingerprint: expect.stringMatching(/^[a-f0-9]{32}$/u),
        lastUsedAt: "2026-11-02T09:05:00.000Z",
        activeTaskCount: 1,
      }],
      audit: [{
        action: "granted",
        purpose: "database",
        version: 2,
        result: "succeeded",
        actorDigest: "c".repeat(32),
        taskDigest: "e".repeat(32),
      }],
    });
    expect(JSON.stringify(listPayload)).not.toMatch(
      /fixture-db-password|ciphertext|decrypt|hmacv1|company-a|project-a|user-a/iu,
    );

    const single = await handleManagementCredentialsRequest(
      new Request("https://gateway.example/management/credentials/DB_PASSWORD?projectId=project-a"),
      dependencies,
    );
    expect(single.status).toBe(200);
    const singlePayload = await single.json();
    expect(singlePayload).toMatchObject({
      credential: {
        name: "DB_PASSWORD",
        version: 2,
        scopeFingerprint: expect.stringMatching(/^[a-f0-9]{32}$/u),
      },
    });
    expect(singlePayload.credential).not.toHaveProperty("fingerprint");
    expect(JSON.stringify(singlePayload)).not.toMatch(/hmacv1|fixture-db-password|ciphertext/iu);

    expect(await (await handleManagementCredentialsRequest(
      new Request("https://gateway.example/management/credentials/DB_PASSWORD/audit?projectId=project-a"),
      dependencies,
    )).json()).toMatchObject({ audit: [{ action: "granted" }] });
  });

  it("returns 404 for an unknown credential and propagates optimistic version conflicts as 409", async () => {
    const dependencies = fixture();
    const missing = await handleManagementCredentialsRequest(
      new Request("https://gateway.example/management/credentials/UNKNOWN?projectId=project-a"),
      dependencies,
    );
    expect(missing.status).toBe(404);
    await expect(missing.json()).resolves.toMatchObject({ errorCode: "credential_not_found" });

    const deleted = await handleManagementCredentialsRequest(
      jsonRequest("/management/credentials/DB_PASSWORD", { projectId: "project-a" }, "DELETE"),
      dependencies,
    );
    expect(deleted.status).toBe(200);
    expect(dependencies.vault.delete).toHaveBeenCalledWith({
      companyId: "company-a",
      projectId: "project-a",
      name: "DB_PASSWORD",
      actorUserId: "user-a",
    });

    const conflict = await handleManagementCredentialsRequest(
      jsonRequest("/management/credentials/DB_PASSWORD", {
        projectId: "project-a",
        name: "DB_PASSWORD",
        purpose: "database",
        value: "fixture-db-password-v3",
        expectedVersion: 1,
      }, "PUT"),
      fixture({ conflict: true }),
    );
    expect(conflict.status).toBe(409);
    await expect(conflict.json()).resolves.toMatchObject({ errorCode: "credential_version_conflict" });

    const unknownDelete = await handleManagementCredentialsRequest(
      jsonRequest("/management/credentials/DB_PASSWORD", { projectId: "project-a" }, "DELETE"),
      fixture({ missing: true }),
    );
    expect(unknownDelete.status).toBe(404);
  });
});

function fixture(options: { conflict?: boolean; missing?: boolean } = {}) {
  const vault = {
    listMetadata: vi.fn(async () => options.missing ? [] : [metadata]),
    readMetadata: vi.fn(async (input: { name: string }) => (
      options.missing || input.name !== "DB_PASSWORD" ? null : metadata
    )),
    listAudit: vi.fn(async () => options.missing ? [] : audit),
    listUsageSummary: vi.fn(async () => options.missing
      ? []
      : [{ name: "DB_PASSWORD", lastUsedAt: "2026-11-02T09:05:00.000Z", activeTaskCount: 1 }]),
    put: vi.fn(async () => {
      if (options.conflict) throw new VaultError("credential_version_conflict", "stale version");
      return metadata;
    }),
    readLatest: vi.fn(),
    revoke: vi.fn(async () => undefined),
    delete: vi.fn(async (input: { name: string }) => {
      if (options.missing || input.name !== "DB_PASSWORD") {
        throw new VaultError("credential_not_found", "Credential is not configured");
      }
    }),
  } satisfies Record<keyof VaultStore, unknown>;
  const projectBindings = {
    list: vi.fn(async () => [
      { projectId: "project-a", name: "交付平台", configVersion: 1 },
      { projectId: "project-foreign", name: "外部项目", configVersion: 1 },
    ]),
    resolveHaGroup: vi.fn(async (projectId: string) => {
      if (projectId === "project-a") return HA_GROUP_ID;
      if (projectId === "project-foreign") return "f".repeat(32);
      return null;
    }),
    replace: vi.fn(),
  } as unknown as ProjectBindingStore;
  return {
    session,
    vault,
    masterKey: { version: 1, bytes: Buffer.alloc(32, 1) },
    projectBindings,
  };
}

function jsonRequest(path: string, body: unknown, method = "POST"): Request {
  return new Request(`https://gateway.example${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
