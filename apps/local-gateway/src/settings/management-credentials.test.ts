import { describe, expect, it, vi } from "vitest";

import type { ProjectBindingStore } from "../model/project-bindings";
import type { CredentialMetadata } from "../vault/store";
import { handleManagementCredentialsRequest } from "./management-credentials";

const session = {
  userId: "user-a",
  companyId: "company-a",
  haGroupId: "a".repeat(32),
  nodeId: "b".repeat(32),
};

describe("management credential center", () => {
  it("lists only redacted metadata for a project bound to this gateway", async () => {
    const dependencies = fixture();

    const response = await handleManagementCredentialsRequest(
      new Request("https://gateway.example/management/credentials?projectId=project-a"),
      dependencies,
    );

    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload).toMatchObject({ credentials: [{ name: "GIT_TOKEN", purpose: "git", version: 2 }] });
    expect(payload.credentials[0]).toHaveProperty("scopeFingerprint", expect.stringMatching(/^[a-f0-9]{32}$/u));
    expect(payload.credentials[0]).not.toHaveProperty("fingerprint");
    expect(JSON.stringify(payload)).not.toMatch(/fixture-secret|hmacv1|ciphertext|company-a/iu);
  });

  it("creates and rotates a credential with optimistic version checks", async () => {
    const dependencies = fixture();
    const onChanged = vi.fn(async () => undefined);
    dependencies.onChanged = onChanged;

    const created = await handleManagementCredentialsRequest(jsonRequest("/management/credentials", {
      projectId: "project-a",
      name: "DB_PASSWORD",
      purpose: "database",
      value: "fixture-db-password-v1",
      expectedVersion: null,
    }), dependencies);
    expect(created.status).toBe(201);
    expect(dependencies.vault.put).toHaveBeenCalledWith({
      companyId: "company-a",
      projectId: "project-a",
      name: "DB_PASSWORD",
      purpose: "database",
      plaintext: "fixture-db-password-v1",
      expectedVersion: null,
      masterKey: dependencies.masterKey,
      actorUserId: "user-a",
    });
    expect(onChanged).toHaveBeenCalledOnce();

    const rotated = await handleManagementCredentialsRequest(jsonRequest("/management/credentials/DB_PASSWORD", {
      projectId: "project-a",
      name: "DB_PASSWORD",
      purpose: "database",
      value: "fixture-db-password-v2",
      expectedVersion: 1,
    }, "PUT"), dependencies);
    expect(rotated.status).toBe(200);
    expect(dependencies.vault.put).toHaveBeenLastCalledWith(expect.objectContaining({
      plaintext: "fixture-db-password-v2",
      expectedVersion: 1,
    }));
    expect(JSON.stringify(await rotated.json())).not.toContain("fixture-db-password");
    expect(onChanged).toHaveBeenCalledTimes(2);
  });

  it("revokes by exact version and supports generic environment variables", async () => {
    const dependencies = fixture();
    const onChanged = vi.fn(async () => undefined);
    dependencies.onChanged = onChanged;

    const response = await handleManagementCredentialsRequest(jsonRequest(
      "/management/credentials/GIT_TOKEN/revoke",
      { projectId: "project-a", version: 2 },
    ), dependencies);

    expect(response.status).toBe(200);
    expect(dependencies.vault.revoke).toHaveBeenCalledWith({
      companyId: "company-a",
      projectId: "project-a",
      name: "GIT_TOKEN",
      version: 2,
      actorUserId: "user-a",
    });
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it("rejects unbound projects, invalid purposes, and secrets in response data", async () => {
    const dependencies = fixture();

    const unbound = await handleManagementCredentialsRequest(
      new Request("https://gateway.example/management/credentials?projectId=project-unbound"),
      dependencies,
    );
    expect(unbound.status).toBe(403);
    await expect(unbound.json()).resolves.toMatchObject({ errorCode: "credential_project_not_bound" });

    const invalid = await handleManagementCredentialsRequest(jsonRequest("/management/credentials", {
      projectId: "project-a",
      name: "MODEL_NAME",
      purpose: "api-key",
      value: "fixture-secret",
      expectedVersion: null,
    }), dependencies);
    expect(invalid.status).toBe(400);
  });
});

function fixture() {
  const metadata: CredentialMetadata = {
    name: "GIT_TOKEN",
    purpose: "git",
    version: 2,
    fingerprint: "hmacv1:" + "d".repeat(64),
    status: "configured",
    updatedAt: "2026-11-02T09:00:00.000Z",
  };
  const vault = {
    listMetadata: vi.fn(async () => [metadata]),
    readMetadata: vi.fn(async () => metadata),
    listAudit: vi.fn(async () => []),
    listUsageSummary: vi.fn(async () => [{ name: "GIT_TOKEN", lastUsedAt: null, activeTaskCount: 0 }]),
    put: vi.fn(async () => metadata),
    readLatest: vi.fn(),
    revoke: vi.fn(async () => undefined),
    delete: vi.fn(async () => undefined),
  };
  const projectBindings = {
    list: vi.fn(async () => [{ projectId: "project-a", name: "交付平台", configVersion: 1 }]),
    resolveHaGroup: vi.fn(async (projectId: string) => projectId === "project-a" ? session.haGroupId : null),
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
