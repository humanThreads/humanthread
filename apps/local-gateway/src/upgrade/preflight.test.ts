import { describe, expect, it } from "vitest";

import { preflightGatewayUpgrade, type GatewayRelease, type HaNodeState } from "./preflight";

const release: GatewayRelease = {
  version: "1.4.0",
  digest: `sha256:${"a".repeat(64)}`,
  signature: "ed25519:fixture-signature",
  channel: "stable",
  schemaVersion: 7,
  contractVersion: 2,
  baseImageDigests: [`sha256:${"b".repeat(64)}`],
  publishedAt: "2026-11-04T00:00:00.000Z",
};

const nodes: HaNodeState[] = [
  { nodeId: "a".repeat(32), version: "1.3.0", healthy: true, leader: true },
  { nodeId: "b".repeat(32), version: "1.3.0", healthy: true, leader: false },
];

function input(overrides: Record<string, unknown> = {}) {
  return {
    release,
    diskFreeBytes: 20 * 1024 ** 3,
    requiredDiskBytes: 4 * 1024 ** 3,
    backupAvailable: true,
    currentSchemaVersion: 7,
    currentContractVersion: 2,
    nodes,
    ...overrides,
  };
}

describe("gateway upgrade preflight", () => {
  it("passes when disk, backup, schema, contract and HA alignment are all satisfied", () => {
    const result = preflightGatewayUpgrade(input());
    expect(result.ok).toBe(true);
    expect(result.checks.every((check) => check.status === "pass")).toBe(true);
  });

  it("blocks on insufficient disk space", () => {
    const result = preflightGatewayUpgrade(input({ diskFreeBytes: 1 * 1024 ** 3 }));
    expect(result).toMatchObject({ ok: false, code: "upgrade_disk_insufficient" });
  });

  it("blocks when no verified backup is available", () => {
    const result = preflightGatewayUpgrade(input({ backupAvailable: false }));
    expect(result).toMatchObject({ ok: false, code: "upgrade_backup_unavailable" });
  });

  it("blocks a schema downgrade and allows a forward schema migration", () => {
    expect(preflightGatewayUpgrade(input({ currentSchemaVersion: 8 })))
      .toMatchObject({ ok: false, code: "upgrade_schema_incompatible" });
    expect(preflightGatewayUpgrade(input({ currentSchemaVersion: 6 }))).toMatchObject({ ok: true });
  });

  it("blocks a contract version mismatch in either direction", () => {
    expect(preflightGatewayUpgrade(input({ currentContractVersion: 1 })))
      .toMatchObject({ ok: false, code: "upgrade_contract_incompatible" });
    expect(preflightGatewayUpgrade(input({ currentContractVersion: 3 })))
      .toMatchObject({ ok: false, code: "upgrade_contract_incompatible" });
  });

  it("blocks when HA nodes run different versions", () => {
    const drifted = [
      { nodeId: "a".repeat(32), version: "1.3.0", healthy: true, leader: true },
      { nodeId: "b".repeat(32), version: "1.2.0", healthy: true, leader: false },
    ];
    expect(preflightGatewayUpgrade(input({ nodes: drifted })))
      .toMatchObject({ ok: false, code: "upgrade_ha_version_drift" });
  });

  it("rejects an invalid release digest, signature or version", () => {
    expect(preflightGatewayUpgrade(input({ release: { ...release, digest: "sha256:bad" } })))
      .toMatchObject({ ok: false, code: "upgrade_release_invalid" });
    expect(preflightGatewayUpgrade(input({ release: { ...release, signature: "" } })))
      .toMatchObject({ ok: false, code: "upgrade_release_invalid" });
    expect(preflightGatewayUpgrade(input({ release: { ...release, version: "v1" } })))
      .toMatchObject({ ok: false, code: "upgrade_release_invalid" });
  });
});
