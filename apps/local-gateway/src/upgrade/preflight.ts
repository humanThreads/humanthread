import { parseSemVer } from "../packs/semver";

export type VersionChannel = "stable" | "lts" | "internal" | "canary";

export interface GatewayRelease {
  readonly version: string;
  readonly digest: string;
  readonly signature: string;
  readonly channel: VersionChannel;
  readonly schemaVersion: number;
  readonly contractVersion: number;
  readonly baseImageDigests: readonly string[];
  readonly publishedAt: string;
}

export interface HaNodeState {
  readonly nodeId: string;
  readonly version: string;
  readonly healthy: boolean;
  readonly leader: boolean;
}

export interface PreflightCheck {
  readonly key: "release" | "disk" | "backup" | "schema" | "contract" | "ha";
  readonly status: "pass" | "fail";
  readonly detail: string;
}

export interface PreflightResult {
  readonly ok: boolean;
  readonly code?: string;
  readonly checks: readonly PreflightCheck[];
}

const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/u;

export function isGatewayRelease(value: GatewayRelease): boolean {
  if (!parseSemVer(value.version)) return false;
  if (!DIGEST_PATTERN.test(value.digest)) return false;
  if (value.signature.trim().length < 8) return false;
  if (!["stable", "lts", "internal", "canary"].includes(value.channel)) return false;
  if (!Number.isSafeInteger(value.schemaVersion) || value.schemaVersion < 1) return false;
  if (!Number.isSafeInteger(value.contractVersion) || value.contractVersion < 1) return false;
  if (!value.baseImageDigests.every((digest) => DIGEST_PATTERN.test(digest))) return false;
  return Number.isFinite(Date.parse(value.publishedAt));
}

export function preflightGatewayUpgrade(input: {
  release: GatewayRelease;
  diskFreeBytes: number;
  requiredDiskBytes: number;
  backupAvailable: boolean;
  currentSchemaVersion: number;
  currentContractVersion: number;
  nodes: readonly HaNodeState[];
}): PreflightResult {
  const checks: PreflightCheck[] = [];
  const fail = (key: PreflightCheck["key"], code: string, detail: string): PreflightResult => {
    checks.push({ key, status: "fail", detail });
    return { ok: false, code, checks };
  };

  if (!isGatewayRelease(input.release)) {
    return fail("release", "upgrade_release_invalid", "发布物版本、摘要或签名不合法");
  }
  checks.push({ key: "release", status: "pass", detail: `版本 ${input.release.version}` });

  if (!Number.isFinite(input.diskFreeBytes) || input.diskFreeBytes < input.requiredDiskBytes) {
    return fail("disk", "upgrade_disk_insufficient", "升级所需磁盘空间不足");
  }
  checks.push({ key: "disk", status: "pass", detail: "磁盘空间满足" });

  if (!input.backupAvailable) {
    return fail("backup", "upgrade_backup_unavailable", "升级前备份不可用");
  }
  checks.push({ key: "backup", status: "pass", detail: "备份可用" });

  if (input.release.schemaVersion < input.currentSchemaVersion) {
    return fail("schema", "upgrade_schema_incompatible", "禁止降级数据库 schema");
  }
  checks.push({ key: "schema", status: "pass", detail: "schema 向前兼容" });

  if (input.release.contractVersion !== input.currentContractVersion) {
    return fail("contract", "upgrade_contract_incompatible", "网关与 Worker 契约版本不一致");
  }
  checks.push({ key: "contract", status: "pass", detail: "契约版本一致" });

  if (input.nodes.length === 0 || new Set(input.nodes.map((node) => node.version)).size !== 1) {
    return fail("ha", "upgrade_ha_version_drift", "HA 节点版本不一致");
  }
  checks.push({ key: "ha", status: "pass", detail: "HA 节点版本对齐" });

  return { ok: true, checks };
}
