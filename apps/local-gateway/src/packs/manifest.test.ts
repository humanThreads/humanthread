import { describe, expect, it } from "vitest";

import { parseManifestV2 } from "./manifest";

const DIGEST = `sha256:${"a".repeat(64)}`;

function manifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 2,
    kind: "agent",
    name: "codex-cli",
    version: "0.42.1",
    entry: "bin/codex",
    args: ["--sandbox", "workspace-write"],
    compat: { baseImage: ">=1.8.0 <2.0", contract: 2 },
    digest: DIGEST,
    signature: { keyId: "platform-plugin-trust-root-1", sig: "c2lnbmF0dXJl" },
    envPack: "prod-env-git-db@3",
    resources: { cpu: 2, memoryMiB: 4096 },
    ...overrides,
  };
}

function withCompat(overrides: Record<string, unknown>): Record<string, unknown> {
  return manifest({ compat: { baseImage: ">=1.8.0 <2.0", contract: 2, ...overrides } });
}

function expectPackError(operation: () => unknown, code: string): void {
  try {
    operation();
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    expect((error as Error & { code?: string }).code).toBe(code);
    expect((error as Error).message).toMatch(/[\u4e00-\u9fff]/u);
    return;
  }
  throw new Error(`expected error code ${code}`);
}

describe("pack manifest v2 parsing", () => {
  it("parses a valid agent manifest and keeps the optional fields", () => {
    expect(parseManifestV2(manifest())).toEqual({
      schemaVersion: 2,
      kind: "agent",
      name: "codex-cli",
      version: "0.42.1",
      entry: "bin/codex",
      args: ["--sandbox", "workspace-write"],
      compat: { baseImage: ">=1.8.0 <2.0", contract: 2 },
      digest: DIGEST,
      signature: { keyId: "platform-plugin-trust-root-1", sig: "c2lnbmF0dXJl" },
      envPack: "prod-env-git-db@3",
      resources: { cpu: 2, memoryMiB: 4096 },
    });
  });

  it("accepts env and plugin kinds and drops absent optional fields", () => {
    const env = parseManifestV2(manifest({
      kind: "env",
      name: "prod-env-git-db",
      entry: "env.json",
      args: undefined,
      envPack: undefined,
      resources: undefined,
    }));
    expect(env.kind).toBe("env");
    expect("args" in env).toBe(false);
    expect("envPack" in env).toBe(false);
    expect("resources" in env).toBe(false);

    expect(parseManifestV2(manifest({ kind: "plugin", name: "video-trim" })).kind).toBe("plugin");
  });

  it("normalizes a decimal string contract version to an integer", () => {
    const parsed = parseManifestV2(withCompat({ contract: "2" }));
    expect(parsed.compat.contract).toBe(2);
  });

  it("rejects non-object input with a stable code", () => {
    expectPackError(() => parseManifestV2(null), "pack_manifest_invalid");
    expectPackError(() => parseManifestV2("manifest"), "pack_manifest_invalid");
  });

  it("rejects a wrong schema version", () => {
    expectPackError(() => parseManifestV2(manifest({ schemaVersion: 1 })), "pack_manifest_invalid_schema_version");
    expectPackError(() => parseManifestV2(manifest({ schemaVersion: "2" })), "pack_manifest_invalid_schema_version");
  });

  it("rejects an unknown kind", () => {
    expectPackError(() => parseManifestV2(manifest({ kind: "runtime" })), "pack_manifest_invalid_kind");
    expectPackError(() => parseManifestV2(manifest({ kind: undefined })), "pack_manifest_invalid_kind");
  });

  it("rejects an unsafe package name", () => {
    expectPackError(() => parseManifestV2(manifest({ name: "Codex CLI" })), "pack_manifest_invalid_name");
    expectPackError(() => parseManifestV2(manifest({ name: "../codex" })), "pack_manifest_invalid_name");
  });

  it("rejects a non-SemVer package version", () => {
    expectPackError(() => parseManifestV2(manifest({ version: "0.42" })), "pack_manifest_invalid_version");
    expectPackError(() => parseManifestV2(manifest({ version: "v0.42.1" })), "pack_manifest_invalid_version");
  });

  it("rejects an entry that escapes the pack root", () => {
    expectPackError(() => parseManifestV2(manifest({ entry: "../bin/codex" })), "pack_manifest_invalid_entry");
    expectPackError(() => parseManifestV2(manifest({ entry: "/bin/codex" })), "pack_manifest_invalid_entry");
    expectPackError(() => parseManifestV2(manifest({ entry: "" })), "pack_manifest_invalid_entry");
  });

  it("rejects malformed args", () => {
    expectPackError(() => parseManifestV2(manifest({ args: ["--flag", 1] })), "pack_manifest_invalid_args");
    expectPackError(() => parseManifestV2(manifest({ args: "--flag" })), "pack_manifest_invalid_args");
  });

  it("rejects a malformed digest", () => {
    expectPackError(() => parseManifestV2(manifest({ digest: "sha256:abc" })), "pack_manifest_invalid_digest");
    expectPackError(() => parseManifestV2(manifest({ digest: `sha256:${"A".repeat(64)}` })), "pack_manifest_invalid_digest");
    expectPackError(() => parseManifestV2(manifest({ digest: `md5:${"a".repeat(64)}` })), "pack_manifest_invalid_digest");
  });

  it("rejects an incomplete signature envelope", () => {
    expectPackError(
      () => parseManifestV2(manifest({ signature: { sig: "c2ln" } })),
      "pack_manifest_invalid_signature",
    );
    expectPackError(
      () => parseManifestV2(manifest({ signature: { keyId: "platform-plugin-trust-root-1", sig: "" } })),
      "pack_manifest_invalid_signature",
    );
  });

  it("rejects an invalid base image compatibility range", () => {
    expectPackError(() => parseManifestV2(withCompat({ baseImage: "not-a-range" })), "pack_manifest_invalid_compat_base_image");
    expectPackError(() => parseManifestV2(withCompat({ baseImage: "" })), "pack_manifest_invalid_compat_base_image");
  });

  it("rejects a non-positive-integer contract version", () => {
    expectPackError(() => parseManifestV2(withCompat({ contract: 0 })), "pack_manifest_invalid_compat_contract");
    expectPackError(() => parseManifestV2(withCompat({ contract: 2.5 })), "pack_manifest_invalid_compat_contract");
    expectPackError(() => parseManifestV2(withCompat({ contract: "two" })), "pack_manifest_invalid_compat_contract");
  });

  it("rejects a malformed env pack reference", () => {
    expectPackError(() => parseManifestV2(manifest({ envPack: "prod-env-git-db" })), "pack_manifest_invalid_env_pack");
    expectPackError(() => parseManifestV2(manifest({ envPack: "@3" })), "pack_manifest_invalid_env_pack");
  });

  it("rejects malformed resource limits", () => {
    expectPackError(() => parseManifestV2(manifest({ resources: { cpu: 0 } })), "pack_manifest_invalid_resources");
    expectPackError(() => parseManifestV2(manifest({ resources: { memoryMiB: 1.5 } })), "pack_manifest_invalid_resources");
    expectPackError(() => parseManifestV2(manifest({ resources: { cpu: 2, diskGiB: 5 } })), "pack_manifest_invalid_resources");
  });

  it("fails closed for unknown top-level fields", () => {
    expectPackError(() => parseManifestV2(manifest({ script: "curl" })), "pack_manifest_unknown_field");
  });
});
