import { describe, expect, it } from "vitest";

import {
  assertVersionCompatible,
  isVersionCompatible,
  parseVersionRef,
  versionRefSchema,
} from "./types";

const DIGEST = `sha256:${"a".repeat(64)}`;

function versionRef(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: "agent",
    version: "codex@1.2.3",
    digest: DIGEST,
    signature: "c2lnbmF0dXJlLWNvbnRlbnQtdmVyc2lvbi1yZWY=",
    compatibility: ">=0.1.0 <0.3.0",
    ...overrides,
  };
}

describe("版本引用", () => {
  it("接受不可变 digest、非空签名和兼容范围", () => {
    const ref = parseVersionRef(versionRef());
    expect(ref).toEqual({
      kind: "agent",
      version: "codex@1.2.3",
      digest: DIGEST,
      signature: "c2lnbmF0dXJlLWNvbnRlbnQtdmVyc2lvbi1yZWY=",
      compatibility: ">=0.1.0 <0.3.0",
    });
    expect(versionRefSchema.safeParse(versionRef()).success).toBe(true);
  });

  it("拒绝非法 kind", () => {
    expect(() => parseVersionRef(versionRef({ kind: "model" })))
      .toThrow(expect.objectContaining({ code: "version_kind_invalid" }));
  });

  it("拒绝 tag-only、缺前缀、大写或长度不符的 digest", () => {
    for (const digest of ["latest", "", `sha256:${"A".repeat(64)}`, `sha256:${"a".repeat(63)}`, `sha512:${"a".repeat(64)}`]) {
      expect(() => parseVersionRef(versionRef({ digest })))
        .toThrow(expect.objectContaining({ code: "version_digest_invalid" }));
    }
  });

  it("拒绝空签名和非法签名编码", () => {
    for (const signature of ["", "   ", "not base64!", 123]) {
      expect(() => parseVersionRef(versionRef({ signature })))
        .toThrow(expect.objectContaining({ code: "version_signature_invalid" }));
    }
  });

  it("拒绝非法兼容范围格式", () => {
    for (const compatibility of ["", "latest", ">=1", "humanthread@1", ">=1.2.3 || <2.0.0"]) {
      expect(() => parseVersionRef(versionRef({ compatibility })))
        .toThrow(expect.objectContaining({ code: "version_compatibility_invalid" }));
    }
  });

  it("拒绝非法版本字符串", () => {
    for (const version of ["", "codex", "codex@latest", "codex@1.2"]) {
      expect(() => parseVersionRef(versionRef({ version })))
        .toThrow(expect.objectContaining({ code: "version_string_invalid" }));
    }
  });

  it("拒绝非对象输入和多余字段", () => {
    expect(() => parseVersionRef(null))
      .toThrow(expect.objectContaining({ code: "version_ref_invalid" }));
    expect(() => parseVersionRef(versionRef({ pinned: true })))
      .toThrow(expect.objectContaining({ code: "version_ref_invalid" }));
  });

  it("按兼容范围判断网关版本", () => {
    const ref = parseVersionRef(versionRef());
    expect(isVersionCompatible(ref, "0.2.0")).toBe(true);
    expect(isVersionCompatible(ref, "0.1.0")).toBe(true);
    expect(isVersionCompatible(ref, "0.0.9")).toBe(false);
    expect(isVersionCompatible(ref, "0.3.0")).toBe(false);
    expect(isVersionCompatible(parseVersionRef(versionRef({ compatibility: "=0.2.0" })), "0.2.1")).toBe(false);
    expect(isVersionCompatible(parseVersionRef(versionRef({ compatibility: "=0.2.0" })), "0.2.0")).toBe(true);
  });

  it("兼容性不满足时抛出稳定错误码", () => {
    const ref = parseVersionRef(versionRef());
    expect(() => assertVersionCompatible(ref, "0.3.0", "agent"))
      .toThrow(expect.objectContaining({ code: "version_contract_incompatible" }));
    expect(() => assertVersionCompatible(ref, "0.2.0", "agent")).not.toThrow();
  });
});
