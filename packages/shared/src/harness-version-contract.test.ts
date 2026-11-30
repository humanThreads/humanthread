import { describe, expect, it } from "vitest";

import { HARNESS_VERSION_CONTRACTS, verifyHarnessVersion } from "./harness-version-contract";

describe("harness version contract", () => {
  it("pins the verified DeepSeek Harness and Claude SDK versions", () => {
    expect(HARNESS_VERSION_CONTRACTS.deepseek).toMatchObject({
      packageName: "@deepseek-ai/dsh",
      profile: "acp",
      exactVersion: "0.2.1-rc.2",
    });
    expect(HARNESS_VERSION_CONTRACTS.claude).toMatchObject({
      packageName: "@anthropic-ai/claude-agent-sdk",
      exactVersion: "0.3.216",
    });
  });

  it("fails closed when the reported version is missing", () => {
    expect(verifyHarnessVersion({ provider: "deepseek", reportedVersion: null }))
      .toEqual({ ok: false, code: "harness_version_missing", expected: "0.2.1-rc.2" });
  });

  it("fails closed on a version drift", () => {
    expect(verifyHarnessVersion({ provider: "claude", reportedVersion: "0.3.217" }))
      .toEqual({ ok: false, code: "harness_version_mismatch", expected: "0.3.216" });
  });

  it("accepts the pinned version", () => {
    expect(verifyHarnessVersion({ provider: "claude", reportedVersion: "0.3.216" })).toEqual({ ok: true });
  });

  it("normalizes surrounding whitespace before comparing", () => {
    expect(verifyHarnessVersion({ provider: "deepseek", reportedVersion: " 0.2.1-rc.2 " })).toEqual({ ok: true });
  });
});
