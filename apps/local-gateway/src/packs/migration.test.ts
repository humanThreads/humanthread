import { describe, expect, it } from "vitest";

import {
  advancePackMigration,
  initialMigrationState,
  planPackMigration,
  rollbackPackMigration,
  type EmbeddedAgentVersion,
} from "./migration";

const embedded: EmbeddedAgentVersion[] = [
  { agentName: "codex", version: "1.2.3", source: "embedded", tasksUsing: 7 },
  { agentName: "claude", version: "2.0.0", source: "embedded", tasksUsing: 3 },
  { agentName: "legacy-only", version: "0.1.0", source: "embedded", tasksUsing: 1 },
];

const packs = [
  { name: "codex", version: "1.2.3", digest: `sha256:${"a".repeat(64)}`, baseImageContract: "2" },
  { name: "claude", version: "2.0.0", digest: `sha256:${"b".repeat(64)}`, baseImageContract: "2" },
];

describe("embedded agent to pack migration planning", () => {
  it("maps embedded agents to equal or newer compatible packs", () => {
    const plan = planPackMigration({
      embedded,
      packs: [...packs, { name: "codex", version: "1.3.0", digest: `sha256:${"c".repeat(64)}`, baseImageContract: "2" }],
      baseImageContract: "2",
      now: new Date("2026-11-04T00:00:00.000Z"),
      dualRunDays: 14,
    });
    expect(plan.mapping).toEqual([
      { agentName: "codex", fromVersion: "1.2.3", toVersion: "1.3.0" },
      { agentName: "claude", fromVersion: "2.0.0", toVersion: "2.0.0" },
    ]);
    expect(plan.unsupported.map((item) => item.agentName)).toEqual(["legacy-only"]);
    expect(plan.unsupported[0]!.reason).toBe("pack_not_found");
    expect(plan.dualRunEndsAt).toBe("2026-11-18T00:00:00.000Z");
  });

  it("rejects packs that do not match the base image contract", () => {
    const plan = planPackMigration({
      embedded: [embedded[0]!],
      packs: [{ ...packs[0]!, baseImageContract: "1" }],
      baseImageContract: "2",
      now: new Date("2026-11-04T00:00:00.000Z"),
      dualRunDays: 7,
    });
    expect(plan.mapping).toEqual([]);
    expect(plan.unsupported[0]).toMatchObject({ agentName: "codex", reason: "base_image_incompatible" });
  });

  it("never downgrades an embedded agent version", () => {
    const plan = planPackMigration({
      embedded: [embedded[0]!],
      packs: [{ ...packs[0]!, version: "1.0.0" }],
      baseImageContract: "2",
      now: new Date("2026-11-04T00:00:00.000Z"),
      dualRunDays: 7,
    });
    expect(plan.unsupported[0]).toMatchObject({ agentName: "codex", reason: "no_compatible_upgrade" });
  });
});

describe("dual-run migration state machine", () => {
  const plan = planPackMigration({
    embedded: [embedded[0]!, embedded[1]!],
    packs,
    baseImageContract: "2",
    now: new Date("2026-11-04T00:00:00.000Z"),
    dualRunDays: 14,
  });

  it("starts legacy-only and requires explicit dual-run entry", () => {
    const state = initialMigrationState(plan);
    expect(state.phase).toBe("legacy_only");
    const result = advancePackMigration(state, "start_dual_run");
    expect(result).toMatchObject({ ok: true, state: { phase: "dual_run" } });
  });

  it("only switches to pack-only after the dual-run window and a successful verification", () => {
    let state = initialMigrationState(plan);
    const started = advancePackMigration(state, "start_dual_run");
    if (!started.ok) throw new Error("unexpected");
    state = started.state;
    expect(advancePackMigration(state, "cut_over", new Date("2026-11-10T00:00:00.000Z")))
      .toMatchObject({ ok: false, code: "migration_dual_run_not_finished" });
    const early = advancePackMigration(state, "cut_over", new Date("2026-11-18T00:00:00.000Z"));
    expect(early).toMatchObject({ ok: false, code: "migration_verification_required" });
    const verified = advancePackMigration(early.ok ? early.state : state, "record_verification", new Date("2026-11-18T00:00:00.000Z"));
    if (!verified.ok) throw new Error("unexpected");
    expect(advancePackMigration(verified.state, "cut_over", new Date("2026-11-18T00:00:00.000Z")))
      .toMatchObject({ ok: true, state: { phase: "pack_only" } });
  });

  it("allows rollback to legacy during the dual-run window", () => {
    let state = initialMigrationState(plan);
    const started = advancePackMigration(state, "start_dual_run");
    if (!started.ok) throw new Error("unexpected");
    state = started.state;
    const rolled = advancePackMigration(state, "rollback");
    expect(rolled).toMatchObject({ ok: true, state: { phase: "rolled_back" } });
    expect(advancePackMigration(state, "rollback")).toMatchObject({ ok: true });
    expect(() => rollbackPackMigration(initialMigrationState(plan), "not_started"))
      .toThrowError(expect.objectContaining({ code: "migration_rollback_invalid" }));
  });
});
