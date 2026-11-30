import { describe, expect, it } from "vitest";

import {
  assertFrozenUnchanged,
  freezeTaskPacks,
  type FrozenTaskPacks,
  type PackReference,
} from "./freeze";

const BASE_IMAGE = `sha256:${"f".repeat(64)}`;
const NOW = new Date("2026-11-04T03:00:00.000Z");
const now = () => NOW;

const AGENT: PackReference = {
  kind: "agent",
  name: "codex-cli",
  version: "0.42.1",
  digest: `sha256:${"a".repeat(64)}`,
};
const ENV: PackReference = {
  kind: "env",
  name: "prod-env-git-db",
  version: "3.0.0",
  digest: `sha256:${"b".repeat(64)}`,
};
const PLUGIN: PackReference = {
  kind: "plugin",
  name: "video-trim",
  version: "1.2.0",
  digest: `sha256:${"c".repeat(64)}`,
};

function freeze(input: Partial<Parameters<typeof freezeTaskPacks>[0]> = {}): FrozenTaskPacks {
  return freezeTaskPacks({
    baseImageDigest: BASE_IMAGE,
    agent: AGENT,
    envs: [ENV],
    plugins: [PLUGIN],
    now,
    ...input,
  });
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

describe("task pack freeze references", () => {
  it("freezes base image, agent, env and plugin references with a digest", () => {
    const frozen = freeze();
    expect(frozen.baseImageDigest).toBe(BASE_IMAGE);
    expect(frozen.agent).toEqual(AGENT);
    expect(frozen.envs).toEqual([ENV]);
    expect(frozen.plugins).toEqual([PLUGIN]);
    expect(frozen.digest).toMatch(/^sha256:[a-f0-9]{64}$/u);
    expect(frozen.frozenAt).toBe(NOW.toISOString());
  });

  it("freezes the reference set immutably", () => {
    const frozen = freeze();
    expect(Object.isFrozen(frozen)).toBe(true);
    expect(Object.isFrozen(frozen.envs)).toBe(true);
    expect(Object.isFrozen(frozen.plugins)).toBe(true);
    expect(Object.isFrozen(frozen.agent)).toBe(true);
    expect(() => {
      (frozen.plugins as PackReference[]).push(PLUGIN);
    }).toThrow();
    expect(() => {
      (frozen.agent as { version: string }).version = "9.9.9";
    }).toThrow();
  });

  it("produces a stable digest regardless of input ordering", () => {
    const secondEnv: PackReference = {
      kind: "env",
      name: "analytics-env",
      version: "1.0.0",
      digest: `sha256:${"d".repeat(64)}`,
    };
    const first = freeze();
    const reordered = freezeTaskPacks({
      baseImageDigest: BASE_IMAGE,
      agent: AGENT,
      envs: [ENV],
      plugins: [PLUGIN],
      now: () => new Date("2030-01-01T00:00:00.000Z"),
    });
    expect(reordered.digest).toBe(first.digest);
    const withBoth = freeze({ envs: [ENV, secondEnv] });
    const withBothReordered = freeze({ envs: [secondEnv, ENV] });
    expect(withBoth.digest).toBe(withBothReordered.digest);
    expect(withBoth.digest).not.toBe(first.digest);
  });

  it("accepts registry entry shaped references", () => {
    const frozen = freezeTaskPacks({
      baseImageDigest: BASE_IMAGE,
      agent: { manifest: AGENT },
      envs: [{ manifest: ENV }],
      plugins: [{ manifest: PLUGIN }],
      now,
    });
    expect(frozen.agent).toEqual(AGENT);
    expect(frozen.envs).toEqual([ENV]);
  });

  it("accepts an unchanged frozen reference set", () => {
    const frozen = freeze();
    expect(() => assertFrozenUnchanged(frozen, freeze())).not.toThrow();
    expect(() => assertFrozenUnchanged(frozen, { baseImageDigest: BASE_IMAGE, agent: AGENT, envs: [ENV], plugins: [PLUGIN] })).not.toThrow();
  });

  it("rejects replacing a plugin while the task is running", () => {
    const frozen = freeze();
    const replaced = freeze({ plugins: [{ ...PLUGIN, version: "1.3.0", digest: `sha256:${"e".repeat(64)}` }] });
    expectPackError(() => assertFrozenUnchanged(frozen, replaced), "pack_frozen_reference_changed");
  });

  it("rejects replacing an env pack or the agent pack", () => {
    const frozen = freeze();
    expectPackError(
      () => assertFrozenUnchanged(frozen, freeze({ envs: [{ ...ENV, digest: `sha256:${"1".repeat(64)}` }] })),
      "pack_frozen_reference_changed",
    );
    expectPackError(
      () => assertFrozenUnchanged(frozen, freeze({ agent: { ...AGENT, version: "0.43.0" } })),
      "pack_frozen_reference_changed",
    );
    expectPackError(
      () => assertFrozenUnchanged(frozen, freeze({ envs: [] })),
      "pack_frozen_reference_changed",
    );
  });

  it("rejects replacing the base image digest", () => {
    const frozen = freeze();
    expectPackError(
      () => assertFrozenUnchanged(frozen, freeze({ baseImageDigest: `sha256:${"9".repeat(64)}` })),
      "pack_frozen_reference_changed",
    );
  });

  it("rejects a pack reference of the wrong kind", () => {
    expectPackError(
      () => freeze({ envs: [AGENT] }),
      "pack_freeze_kind_mismatch",
    );
    expectPackError(
      () => freeze({ agent: ENV }),
      "pack_freeze_kind_mismatch",
    );
  });

  it("rejects an invalid base image digest", () => {
    expectPackError(
      () => freeze({ baseImageDigest: "1.8.3" }),
      "pack_frozen_base_image_invalid",
    );
  });

  it("rejects duplicate refs with conflicting digests", () => {
    expectPackError(
      () => freeze({ envs: [ENV, { ...ENV, digest: `sha256:${"2".repeat(64)}` }] }),
      "pack_frozen_reference_duplicate",
    );
  });
});
