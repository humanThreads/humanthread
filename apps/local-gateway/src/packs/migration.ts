/**
 * 内嵌 Agent → 包化迁移（设计文档 §6.5 / §20）：计划 → 双跑窗口 → 校验后切包 → 可回滚。
 * 只做状态机与计划计算，不触碰文件系统与数据库；由运行时注入实际切换动作。
 */
import { compareSemVer, parseSemVer } from "./semver";

export interface EmbeddedAgentVersion {
  readonly agentName: string;
  readonly version: string;
  readonly source: "embedded";
  readonly tasksUsing: number;
}

export interface PackRef {
  readonly name: string;
  readonly version: string;
  readonly digest: string;
  readonly baseImageContract: string;
}

export type MigrationUnsupportedReason =
  | "pack_not_found"
  | "base_image_incompatible"
  | "no_compatible_upgrade";

export interface MigrationPlan {
  readonly mapping: readonly {
    readonly agentName: string;
    readonly fromVersion: string;
    readonly toVersion: string;
  }[];
  readonly unsupported: readonly {
    readonly agentName: string;
    readonly reason: MigrationUnsupportedReason;
  }[];
  readonly dualRunEndsAt: string;
}

export function planPackMigration(input: {
  embedded: readonly EmbeddedAgentVersion[];
  packs: readonly PackRef[];
  baseImageContract: string;
  now: Date;
  dualRunDays: number;
}): MigrationPlan {
  const mapping: MigrationPlan["mapping"][number][] = [];
  const unsupported: MigrationPlan["unsupported"][number][] = [];
  for (const agent of input.embedded) {
    const named = input.packs.filter((pack) => pack.name === agent.agentName);
    if (named.length === 0) {
      unsupported.push({ agentName: agent.agentName, reason: "pack_not_found" });
      continue;
    }
    const compatible = named.filter((pack) => pack.baseImageContract === input.baseImageContract);
    if (compatible.length === 0) {
      unsupported.push({ agentName: agent.agentName, reason: "base_image_incompatible" });
      continue;
    }
    const from = parseSemVer(agent.version);
    if (!from) {
      unsupported.push({ agentName: agent.agentName, reason: "no_compatible_upgrade" });
      continue;
    }
    const upgrades = compatible
      .filter((pack) => {
        const version = parseSemVer(pack.version);
        return version !== null && compareSemVer(version, from) >= 0;
      })
      .sort((left, right) => compareSemVer(parseSemVer(right.version)!, parseSemVer(left.version)!));
    const target = upgrades[0];
    if (!target) {
      unsupported.push({ agentName: agent.agentName, reason: "no_compatible_upgrade" });
      continue;
    }
    mapping.push({ agentName: agent.agentName, fromVersion: agent.version, toVersion: target.version });
  }
  const dualRunEndsAt = new Date(input.now.getTime() + input.dualRunDays * 24 * 60 * 60 * 1000).toISOString();
  return { mapping, unsupported, dualRunEndsAt };
}

export type MigrationPhase = "legacy_only" | "dual_run" | "pack_only" | "rolled_back";

export interface MigrationState {
  readonly phase: MigrationPhase;
  readonly plan: MigrationPlan;
  readonly verificationRecorded: boolean;
  readonly dualRunStartedAt?: string;
}

export function initialMigrationState(plan: MigrationPlan): MigrationState {
  return { phase: "legacy_only", plan, verificationRecorded: false };
}

export type MigrationAction = "start_dual_run" | "record_verification" | "cut_over" | "rollback";

export type MigrationAdvanceResult =
  | { ok: true; state: MigrationState }
  | { ok: false; code: string; state?: MigrationState };

export function advancePackMigration(
  state: MigrationState,
  action: MigrationAction,
  now: Date = new Date(),
): MigrationAdvanceResult {
  if (action === "start_dual_run") {
    if (state.phase !== "legacy_only") return { ok: false, code: "migration_invalid_transition" };
    return {
      ok: true,
      state: { ...state, phase: "dual_run", dualRunStartedAt: now.toISOString() },
    };
  }
  if (action === "record_verification") {
    if (state.phase !== "dual_run") return { ok: false, code: "migration_invalid_transition" };
    return { ok: true, state: { ...state, verificationRecorded: true } };
  }
  if (action === "cut_over") {
    if (state.phase !== "dual_run") return { ok: false, code: "migration_invalid_transition" };
    if (Date.parse(now.toISOString()) < Date.parse(state.plan.dualRunEndsAt)) {
      return { ok: false, code: "migration_dual_run_not_finished" };
    }
    if (!state.verificationRecorded) return { ok: false, code: "migration_verification_required" };
    return { ok: true, state: { ...state, phase: "pack_only" } };
  }
  if (state.phase !== "dual_run") return { ok: false, code: "migration_invalid_transition" };
  return { ok: true, state: { ...state, phase: "rolled_back" } };
}

export function rollbackPackMigration(state: MigrationState, reason: string): void {
  if (state.phase !== "dual_run" && state.phase !== "pack_only") {
    throw Object.assign(new Error(`无法回滚：${reason}`), { code: "migration_rollback_invalid" });
  }
}
