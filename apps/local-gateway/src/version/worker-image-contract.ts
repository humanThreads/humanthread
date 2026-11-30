import type {
  SelectedWorkerImageVersion,
  WorkerImageCatalogSource,
  WorkerImageCatalogVersion,
} from "./worker-image-catalog";

/**
 * Worker 基础镜像的版本契约（设计文档 §8.1）。
 *
 * 镜像只允许通过不可变 digest 引用；选择时同时校验网关与 Worker 的整数契约版本，
 * 以及镜像要求的最低 DB schema。tag 只用于展示，不参与镜像引用。
 */
export const WORKER_IMAGE_DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/u;
export const WORKER_IMAGE_REFERENCE_PATTERN = /^[^\s@]+@sha256:[a-f0-9]{64}$/u;
export const WORKER_IMAGE_VERSION_ID_PATTERN = /^[a-f0-9]{32}$/u;
export const WORKER_IMAGE_CHANNELS = ["stable", "lts", "internal", "canary"] as const;

export type WorkerImageChannel = (typeof WORKER_IMAGE_CHANNELS)[number];

export interface WorkerImageCompatibilityContract {
  /** 网关 ↔ Worker 双向校验的整数契约版本。 */
  contractVersion: number;
  /** 镜像要求的最低数据库 schema 版本。 */
  schemaVersion: number;
  /** 基础镜像不可变摘要（Agent/环境/插件包按此兼容）。 */
  baseImageDigest: string;
  channel: WorkerImageChannel;
}

export interface GatewayWorkerCompatibility {
  contractVersion: number;
  schemaVersion: number;
}

export interface ContractedWorkerImageVersion extends WorkerImageCatalogVersion {
  contract?: WorkerImageCompatibilityContract | null;
}

export interface ContractedWorkerImageSource extends Omit<WorkerImageCatalogSource, "versions"> {
  versions: readonly ContractedWorkerImageVersion[];
}

export interface ContractedSelectedWorkerImageVersion extends SelectedWorkerImageVersion {
  contract: WorkerImageCompatibilityContract;
}

export interface FrozenWorkerImageSnapshot {
  versionId: string;
  imageReference: string;
  digest: string;
}

/**
 * 把选择结果冻结成执行快照中的不可变镜像引用。
 * 快照只允许 `repo@sha256:...`，tag-only 或自相矛盾的引用直接拒绝。
 */
export function freezeWorkerImageSnapshot(
  selection: SelectedWorkerImageVersion | null | undefined,
): FrozenWorkerImageSnapshot | null {
  if (!selection) return null;
  if (!WORKER_IMAGE_VERSION_ID_PATTERN.test(selection.versionId)
    || !isValidWorkerImageDigest(selection.digest)
    || !isPinnedWorkerImageReference(selection.imageReference)
    || selection.imageReference !== `${selection.repository}@${selection.digest}`) {
    throw workerImageError("worker_image_snapshot_invalid", "Worker image selection cannot be frozen as an immutable snapshot");
  }
  return {
    versionId: selection.versionId,
    imageReference: selection.imageReference,
    digest: selection.digest,
  };
}

export function isValidWorkerImageDigest(value: string): boolean {
  return WORKER_IMAGE_DIGEST_PATTERN.test(value);
}

/** tag-only（`repo:tag`）不是合法冻结引用，必须 `repo@sha256:...`。 */
export function isPinnedWorkerImageReference(value: string): boolean {
  return WORKER_IMAGE_REFERENCE_PATTERN.test(value);
}

export function assertWorkerImageContract(input: {
  digest: string;
  contract?: WorkerImageCompatibilityContract | null | undefined;
  gateway: GatewayWorkerCompatibility;
}): WorkerImageCompatibilityContract {
  if (!isValidWorkerImageDigest(input.digest)) {
    throw workerImageError("worker_image_digest_required", "Worker image must be pinned by an immutable sha256 digest");
  }
  if (!input.contract) {
    throw workerImageError("worker_image_contract_missing", "Worker image compatibility contract is missing");
  }
  const contract = normalizeContract(input.contract);
  if (contract.contractVersion !== input.gateway.contractVersion) {
    throw workerImageError(
      "worker_image_contract_incompatible",
      `Worker image contract ${contract.contractVersion} does not match gateway contract ${input.gateway.contractVersion}`,
    );
  }
  if (contract.schemaVersion > input.gateway.schemaVersion) {
    throw workerImageError(
      "worker_image_schema_incompatible",
      `Worker image requires schema ${contract.schemaVersion} but gateway schema is ${input.gateway.schemaVersion}`,
    );
  }
  return contract;
}

/**
 * 从平台/公司镜像目录选择 Worker 镜像版本。
 *
 * 与 `selectWorkerImageVersion` 的差别：必须带兼容契约与 digest；返回结果附带契约，
 * 供调用方写入槽位/任务执行快照。拒绝 tag-only、跨公司、契约不兼容与 schema 超前。
 */
export function selectContractedWorkerImageVersion(
  sources: readonly ContractedWorkerImageSource[],
  input: {
    companyId: string;
    versionId: string;
    gateway: GatewayWorkerCompatibility;
  },
): ContractedSelectedWorkerImageVersion {
  if (!WORKER_IMAGE_VERSION_ID_PATTERN.test(input.versionId)) {
    throw workerImageError("worker_image_version_not_available", "Worker image version is not available");
  }
  for (const source of sources) {
    if (source.ownerType === "company" && source.companyId !== input.companyId) continue;
    if (source.ownerType === "platform" && source.companyId !== null) continue;
    const version = source.versions.find((candidate) => candidate.id === input.versionId);
    if (!version) continue;
    if (!isValidWorkerImageDigest(version.digest)) {
      throw workerImageError("worker_image_digest_required", "Worker image version must carry an immutable sha256 digest");
    }
    if (!isValidRepository(source.repository)) {
      throw workerImageError("worker_image_catalog_invalid", "Worker image repository is invalid");
    }
    const contract = assertWorkerImageContract({
      digest: version.digest,
      contract: version.contract,
      gateway: input.gateway,
    });
    return {
      versionId: version.id,
      sourceId: source.id,
      sourceName: source.name,
      versionTag: version.tag,
      repository: source.repository,
      digest: version.digest,
      imageReference: `${source.repository}@${version.digest}`,
      contract,
    };
  }
  throw workerImageError("worker_image_version_not_available", "Worker image version is not available");
}

function normalizeContract(contract: WorkerImageCompatibilityContract): WorkerImageCompatibilityContract {
  if (!Number.isSafeInteger(contract.contractVersion) || contract.contractVersion < 1
    || !Number.isSafeInteger(contract.schemaVersion) || contract.schemaVersion < 1
    || !isValidWorkerImageDigest(contract.baseImageDigest)
    || !WORKER_IMAGE_CHANNELS.includes(contract.channel)) {
    throw workerImageError("worker_image_contract_incompatible", "Worker image compatibility contract is invalid");
  }
  return {
    contractVersion: contract.contractVersion,
    schemaVersion: contract.schemaVersion,
    baseImageDigest: contract.baseImageDigest,
    channel: contract.channel,
  };
}

function isValidRepository(repository: string): boolean {
  return /^[^\s@]+$/u.test(repository)
    && !repository.includes("@")
    && !/[:/]$/u.test(repository);
}

export function workerImageError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}
