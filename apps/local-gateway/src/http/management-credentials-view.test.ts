import { describe, expect, it, vi } from "vitest";

import type { ProjectBindingStore } from "../model/project-bindings";
import { createCredentialEncryptionKey } from "../vault/crypto";
import type { VaultStore } from "../vault/store";
import { loadManagementCredentialsView } from "./management-credentials-view";

describe("management credential page view", () => {
  it("loads redacted credentials for the selected bound project", async () => {
    const projectBindings = {
      list: vi.fn(async () => [
        {
          projectId: "project-a",
          name: "交付平台",
          configVersion: 1,
          credentialRequirements: [requirement("DATABASE_URL", "missing")],
        },
        {
          projectId: "project-b",
          name: "内容平台",
          configVersion: 1,
          credentialRequirements: [requirement("DB_PASSWORD", "missing")],
        },
      ]),
    } as unknown as ProjectBindingStore;
    const vault = {
      listMetadata: vi.fn(async () => [{
        name: "DB_PASSWORD",
        purpose: "database" as const,
        version: 2,
        fingerprint: "hmacv1:" + "d".repeat(64),
        status: "configured" as const,
        updatedAt: "2026-11-02T09:00:00.000Z",
      }]),
      listUsageSummary: vi.fn(async () => [{
        name: "DB_PASSWORD",
        lastUsedAt: "2026-11-02T09:05:00.000Z",
        activeTaskCount: 1,
      }]),
      listAudit: vi.fn(async () => [{
        name: "DB_PASSWORD",
        action: "granted" as const,
        purpose: "database" as const,
        version: 2,
        result: "succeeded" as const,
        occurredAt: "2026-11-02T09:05:00.000Z",
        actorDigest: "c".repeat(32),
        taskDigest: "e".repeat(32),
      }]),
    } as unknown as VaultStore;

    const view = await loadManagementCredentialsView({
      companyId: "company-a",
      projectBindings,
      vault,
      selectedProjectId: "project-b",
      mayMutate: true,
      masterKey: createCredentialEncryptionKey("view-fixture-key-material-32bytes!"),
    });

    expect(vault.listMetadata).toHaveBeenCalledWith({ companyId: "company-a", projectId: "project-b" });
    expect(view).toMatchObject({
      selectedProjectId: "project-b",
      projects: [
        { projectId: "project-a", credentialCount: 1, missingCredentialCount: 1 },
        { projectId: "project-b", credentialCount: 1, missingCredentialCount: 0 },
      ],
      credentials: [{
        name: "DB_PASSWORD",
        purpose: "database",
        version: 2,
        status: "configured",
        executionTargets: ["worker"],
        revision: 2,
        sourceType: "humanthread",
        reference: "DB_PASSWORD",
        scopeRef: expect.stringMatching(/^[a-f0-9]{32}$/u),
        lastUsedAt: "2026-11-02T09:05:00.000Z",
        activeTaskCount: 1,
      }],
      audit: [{
        name: "DB_PASSWORD",
        action: "granted",
        purpose: "database",
        version: 2,
        result: "succeeded",
        actorDigest: "c".repeat(32),
        taskDigest: "e".repeat(32),
      }],
    });
    expect(JSON.stringify(view)).not.toMatch(/hmacv1|ciphertext|fixture-secret/iu);
    expect(JSON.stringify(view)).not.toContain("hmacv1:");
  });

  it("returns an empty read model when the management session cannot mutate", async () => {
    const projectBindings = { list: vi.fn(async () => [{ projectId: "project-a" }]) } as unknown as ProjectBindingStore;
    const vault = { listMetadata: vi.fn() } as unknown as VaultStore;

    await expect(loadManagementCredentialsView({
      companyId: "company-a",
      projectBindings,
      vault,
      selectedProjectId: "project-a",
      mayMutate: false,
      masterKey: createCredentialEncryptionKey("view-fixture-key-material-32bytes!"),
    })).resolves.toEqual({ projects: [], selectedProjectId: null, credentials: [], audit: [] });
    expect(vault.listMetadata).not.toHaveBeenCalled();
  });

  it("shows required credentials that are missing from the local vault", async () => {
    const projectBindings = {
      list: vi.fn(async () => [{
        projectId: "project-a",
        name: "交付平台",
        configVersion: 1,
        credentialRequirements: [requirement("DATABASE_URL", "missing")],
      }]),
    } as unknown as ProjectBindingStore;
    const vault = {
      listMetadata: vi.fn(async () => []),
      listUsageSummary: vi.fn(async () => []),
      listAudit: vi.fn(async () => []),
    } as unknown as VaultStore;

    const view = await loadManagementCredentialsView({
      companyId: "company-a",
      projectBindings,
      vault,
      selectedProjectId: "project-a",
      mayMutate: true,
      masterKey: createCredentialEncryptionKey("view-fixture-key-material-32bytes!"),
    });

    expect(view.credentials).toEqual([expect.objectContaining({
      name: "DATABASE_URL",
      purpose: "database",
      executionTargets: ["worker"],
      status: "missing",
      revision: 2,
    })]);
    expect(view.projects[0]).toMatchObject({ credentialCount: 1, missingCredentialCount: 1 });
  });

  it("does not trust a platform configured projection when the local vault has no value", async () => {
    const projectBindings = {
      list: vi.fn(async () => [{
        projectId: "project-a",
        name: "交付平台",
        configVersion: 1,
        credentialRequirements: [requirement("DATABASE_URL", "configured")],
      }]),
    } as unknown as ProjectBindingStore;
    const vault = {
      listMetadata: vi.fn(async () => []),
      listUsageSummary: vi.fn(async () => []),
      listAudit: vi.fn(async () => []),
    } as unknown as VaultStore;

    const view = await loadManagementCredentialsView({
      companyId: "company-a",
      projectBindings,
      vault,
      selectedProjectId: "project-a",
      mayMutate: true,
      masterKey: createCredentialEncryptionKey("view-fixture-key-material-32bytes!"),
    });

    expect(view.credentials).toEqual([expect.objectContaining({
      name: "DATABASE_URL",
      version: null,
      status: "missing",
    })]);
    expect(view.projects[0]).toMatchObject({ credentialCount: 1, missingCredentialCount: 1 });
  });
});

function requirement(
  name: string,
  status: "configured" | "missing" | "rotation_required" | "revoked",
) {
  return {
    name,
    purpose: "database" as const,
    executionTargets: ["worker"] as const,
    status,
    revision: 2,
    sourceType: "humanthread" as const,
    reference: name,
  };
}
