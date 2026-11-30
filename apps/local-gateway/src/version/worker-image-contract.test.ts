import { describe, expect, it } from "vitest";

import {
  assertWorkerImageContract,
  freezeWorkerImageSnapshot,
  isPinnedWorkerImageReference,
  selectContractedWorkerImageVersion,
  type ContractedWorkerImageSource,
  type ContractedWorkerImageVersion,
  type GatewayWorkerCompatibility,
} from "./worker-image-contract";

const PLATFORM_VERSION_ID = "1".repeat(32);
const COMPANY_VERSION_ID = "2".repeat(32);
const DIGEST_A = `sha256:${"a".repeat(64)}`;
const DIGEST_B = `sha256:${"b".repeat(64)}`;
const BASE_DIGEST = `sha256:${"c".repeat(64)}`;

const gateway: GatewayWorkerCompatibility = {
  contractVersion: 2,
  schemaVersion: 7,
};

function platformVersion(
  overrides: Partial<ContractedWorkerImageVersion> & {
    contract?: Partial<ContractedWorkerImageVersion["contract"]>;
  } = {},
): ContractedWorkerImageVersion {
  const base: ContractedWorkerImageVersion = {
    id: PLATFORM_VERSION_ID,
    tag: "20261104",
    digest: DIGEST_A,
    publishedAt: "2026-11-04T00:00:00.000Z",
    contract: {
      contractVersion: 2,
      schemaVersion: 7,
      baseImageDigest: BASE_DIGEST,
      channel: "stable",
    },
  };
  return {
    ...base,
    ...overrides,
    contract: { ...base.contract!, ...overrides.contract },
  };
}

function sources(): ContractedWorkerImageSource[] {
  return [{
    id: "3".repeat(32),
    ownerType: "platform",
    companyId: null,
    name: "标准 Worker",
    repository: "registry.internal/worker",
    versions: [platformVersion()],
  }, {
    id: "4".repeat(32),
    ownerType: "company",
    companyId: "company_1",
    name: "公司 Worker",
    repository: "registry.internal/company-worker",
    versions: [{
      id: COMPANY_VERSION_ID,
      tag: "20261104-company",
      digest: DIGEST_B,
      publishedAt: "2026-11-03T00:00:00.000Z",
      contract: {
        contractVersion: 2,
        schemaVersion: 7,
        baseImageDigest: `sha256:${"d".repeat(64)}`,
        channel: "lts",
      },
    }],
  }];
}

function withVersion(version: ContractedWorkerImageVersion): ContractedWorkerImageSource[] {
  return [{ ...sources()[0]!, versions: [version] }];
}

describe("Worker 镜像契约兼容选择", () => {
  it("只选择带 digest 且契约兼容的平台/本公司不可变版本", () => {
    expect(selectContractedWorkerImageVersion(sources(), {
      companyId: "company_1",
      versionId: PLATFORM_VERSION_ID,
      gateway,
    })).toEqual({
      versionId: PLATFORM_VERSION_ID,
      sourceId: "3".repeat(32),
      sourceName: "标准 Worker",
      versionTag: "20261104",
      repository: "registry.internal/worker",
      digest: DIGEST_A,
      imageReference: `registry.internal/worker@${DIGEST_A}`,
      contract: {
        contractVersion: 2,
        schemaVersion: 7,
        baseImageDigest: BASE_DIGEST,
        channel: "stable",
      },
    });
  });

  it("拒绝 tag-only 或缺失 digest 的版本（worker_image_digest_required）", () => {
    for (const digest of ["latest", "", "20261104", `sha256:${"A".repeat(64)}`]) {
      expect(() => selectContractedWorkerImageVersion(withVersion({ ...platformVersion(), digest }), {
        companyId: "company_1",
        versionId: PLATFORM_VERSION_ID,
        gateway,
      })).toThrow(expect.objectContaining({ code: "worker_image_digest_required" }));
    }
  });

  it("拒绝缺失兼容契约的版本（worker_image_contract_missing）", () => {
    expect(() => selectContractedWorkerImageVersion([{
      ...sources()[0]!,
      versions: [{ id: PLATFORM_VERSION_ID, tag: "20261104", digest: DIGEST_A, publishedAt: null }],
    }], {
      companyId: "company_1",
      versionId: PLATFORM_VERSION_ID,
      gateway,
    })).toThrow(expect.objectContaining({ code: "worker_image_contract_missing" }));
  });

  it("拒绝契约版本不一致的镜像（worker_image_contract_incompatible）", () => {
    for (const contractVersion of [1, 3]) {
      expect(() => selectContractedWorkerImageVersion(withVersion(platformVersion({
        contract: { contractVersion },
      })), {
        companyId: "company_1",
        versionId: PLATFORM_VERSION_ID,
        gateway,
      })).toThrow(expect.objectContaining({ code: "worker_image_contract_incompatible" }));
    }
  });

  it("拒绝基础镜像摘要非法的兼容契约", () => {
    expect(() => assertWorkerImageContract({
      digest: DIGEST_A,
      contract: {
        contractVersion: 2,
        schemaVersion: 7,
        baseImageDigest: "latest",
        channel: "stable",
      },
      gateway,
    })).toThrow(expect.objectContaining({ code: "worker_image_contract_incompatible" }));
  });

  it("拒绝要求更高 DB schema 的镜像（worker_image_schema_incompatible），允许向前兼容", () => {
    expect(() => selectContractedWorkerImageVersion(withVersion(platformVersion({
      contract: { schemaVersion: 8 },
    })), {
      companyId: "company_1",
      versionId: PLATFORM_VERSION_ID,
      gateway,
    })).toThrow(expect.objectContaining({ code: "worker_image_schema_incompatible" }));

    expect(selectContractedWorkerImageVersion(withVersion(platformVersion({
      contract: { schemaVersion: 6 },
    })), {
      companyId: "company_1",
      versionId: PLATFORM_VERSION_ID,
      gateway,
    }).contract.schemaVersion).toBe(6);
  });

  it("拒绝跨公司版本与不存在的版本（worker_image_version_not_available）", () => {
    expect(() => selectContractedWorkerImageVersion(sources(), {
      companyId: "company_2",
      versionId: COMPANY_VERSION_ID,
      gateway,
    })).toThrow(expect.objectContaining({ code: "worker_image_version_not_available" }));
    expect(() => selectContractedWorkerImageVersion(sources(), {
      companyId: "company_1",
      versionId: "9".repeat(32),
      gateway,
    })).toThrow(expect.objectContaining({ code: "worker_image_version_not_available" }));
  });

  it("把选择结果冻结为执行快照中的不可变引用，tag-only/矛盾引用被拒绝", () => {
    const selection = selectContractedWorkerImageVersion(sources(), {
      companyId: "company_1",
      versionId: PLATFORM_VERSION_ID,
      gateway,
    });
    expect(freezeWorkerImageSnapshot(selection)).toEqual({
      versionId: PLATFORM_VERSION_ID,
      imageReference: `registry.internal/worker@${DIGEST_A}`,
      digest: DIGEST_A,
    });
    expect(freezeWorkerImageSnapshot(null)).toBeNull();
    expect(() => freezeWorkerImageSnapshot({
      ...selection,
      imageReference: "registry.internal/worker:latest",
    })).toThrow(expect.objectContaining({ code: "worker_image_snapshot_invalid" }));
  });

  it("识别不可变镜像引用：tag-only 不是合法引用", () => {
    expect(isPinnedWorkerImageReference(`registry.internal/worker@${DIGEST_A}`)).toBe(true);
    expect(isPinnedWorkerImageReference("registry.internal/worker:20261104")).toBe(false);
    expect(isPinnedWorkerImageReference("registry.internal/worker:latest")).toBe(false);
    expect(isPinnedWorkerImageReference(`registry.internal/worker@sha256:${"a".repeat(63)}`)).toBe(false);
  });
});
