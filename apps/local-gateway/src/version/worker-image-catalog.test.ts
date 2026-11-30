import { describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";

import {
  fetchAvailableWorkerImageVersions,
  selectWorkerImageVersion,
  type WorkerImageCatalogSource,
} from "./worker-image-catalog";

const PLATFORM_VERSION_ID = "1".repeat(32);
const COMPANY_VERSION_ID = "2".repeat(32);
const IMAGE = `registry.internal/worker@sha256:${"a".repeat(64)}`;

function sources(): WorkerImageCatalogSource[] {
  return [{
    id: "3".repeat(32),
    ownerType: "platform",
    companyId: null,
    name: "标准 Worker",
    repository: "registry.internal/worker",
    versions: [{
      id: PLATFORM_VERSION_ID,
      tag: "20261103",
      digest: `sha256:${"a".repeat(64)}`,
      publishedAt: "2026-11-03T00:00:00.000Z",
    }],
  }, {
    id: "4".repeat(32),
    ownerType: "company",
    companyId: "company_1",
    name: "公司 Worker",
    repository: "registry.internal/company-worker",
    versions: [{
      id: COMPANY_VERSION_ID,
      tag: "20261103-company",
      digest: `sha256:${"b".repeat(64)}`,
      publishedAt: "2026-11-02T00:00:00.000Z",
    }],
  }];
}

describe("Worker image catalog selection", () => {
  it("selects only a platform or current-company immutable version", () => {
    expect(selectWorkerImageVersion(sources(), {
      companyId: "company_1",
      versionId: PLATFORM_VERSION_ID,
    })).toEqual({
      versionId: PLATFORM_VERSION_ID,
      sourceId: "3".repeat(32),
      sourceName: "标准 Worker",
      versionTag: "20261103",
      repository: "registry.internal/worker",
      digest: `sha256:${"a".repeat(64)}`,
      imageReference: IMAGE,
    });

    expect(() => selectWorkerImageVersion(sources(), {
      companyId: "company_2",
      versionId: COMPANY_VERSION_ID,
    })).toThrow(expect.objectContaining({ code: "worker_image_version_not_available" }));
    expect(() => selectWorkerImageVersion([{
      ...sources()[0]!,
      versions: [{ ...sources()[0]!.versions[0]!, digest: "latest" }],
    }], { companyId: "company_1", versionId: PLATFORM_VERSION_ID }))
      .toThrow(expect.objectContaining({ code: "worker_image_catalog_invalid" }));
  });

  it("fetches the authenticated company-scoped catalog without accepting arbitrary endpoints", async () => {
    const root = await import("node:fs/promises").then(({ mkdtemp }) => mkdtemp("/tmp/humanthread-catalog-"));
    const database = await import("../persistence/sqlite").then(({ openGatewayDatabase }) => openGatewayDatabase({
      path: `${root}/gateway.db`,
      mode: "single",
      dataDir: root,
    }));
    const keys = generateKeyPairSync("ed25519");
    const fetch = vi.fn(async () => Response.json({ ok: true, sources: sources() }));
    await expect(fetchAvailableWorkerImageVersions({
      platformUrl: "https://internal.example.com",
      companyId: "company_1",
      database,
      gatewayId: "a".repeat(32),
      privateKey: keys.privateKey,
      fetch,
      now: () => new Date("2026-11-03T00:00:00.000Z"),
      nonce: () => "nonce-0000000000000001",
    })).resolves.toHaveLength(2);
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe("https://internal.example.com/api/gateway/worker-images?companyId=company_1");
    expect((init as RequestInit).headers).toMatchObject({
      "x-gateway-id": "a".repeat(32),
      "x-gateway-signature": expect.any(String),
    });
    expect(JSON.stringify((init as RequestInit).headers)).not.toMatch(/Bearer|token/iu);
    await expect(fetchAvailableWorkerImageVersions({
      platformUrl: "https://evil.invalid",
      companyId: "company_1",
      database,
      gatewayId: "a".repeat(32),
      privateKey: keys.privateKey,
      fetch,
      allowedPlatformUrl: "https://internal.example.com",
    })).rejects.toMatchObject({ code: "worker_image_catalog_endpoint_invalid" });
    database.close();
    await import("node:fs/promises").then(({ rm }) => rm(root, { recursive: true, force: true }));
  });
});
