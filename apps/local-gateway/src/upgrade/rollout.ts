import type { HaNodeState } from "./preflight";

export type RolloutAction =
  | "pause_new_tasks"
  | "upgrade_node"
  | "probe_node"
  | "switch_leader"
  | "probe_all"
  | "resume_new_tasks";

export interface RolloutStep {
  readonly action: RolloutAction;
  readonly nodeId?: string;
}

export type RolloutPlan =
  | { ok: true; steps: readonly RolloutStep[] }
  | { ok: false; code: "upgrade_ha_topology_invalid" };

/** 滚动顺序：升级备用 → 探针 → 切主 → 升级原主 → 全量探针；失败自动回滚镜像。 */
export function planGatewayRollout(nodes: readonly HaNodeState[]): RolloutPlan {
  const leaders = nodes.filter((node) => node.leader);
  const standbys = nodes.filter((node) => !node.leader);
  if (leaders.length !== 1 || standbys.length < 1) {
    return { ok: false, code: "upgrade_ha_topology_invalid" };
  }
  const steps: RolloutStep[] = [{ action: "pause_new_tasks" }];
  for (const standby of standbys) {
    steps.push({ action: "upgrade_node", nodeId: standby.nodeId });
    steps.push({ action: "probe_node", nodeId: standby.nodeId });
  }
  steps.push({ action: "switch_leader", nodeId: standbys[0]!.nodeId });
  steps.push({ action: "upgrade_node", nodeId: leaders[0]!.nodeId });
  steps.push({ action: "probe_node", nodeId: leaders[0]!.nodeId });
  steps.push({ action: "probe_all" });
  steps.push({ action: "resume_new_tasks" });
  return { ok: true, steps };
}

export type RolloutFailureCode =
  | "upgrade_rollout_upgrade_failed"
  | "upgrade_rollout_probe_failed"
  | "upgrade_rollout_switch_failed";

export type ExecuteRolloutResult =
  | { ok: true; completed: readonly RolloutStep[]; rolledBack: false }
  | {
    ok: false;
    code: RolloutFailureCode | "upgrade_ha_topology_invalid";
    completed: readonly RolloutStep[];
    rolledBack: boolean;
  };

export async function executeGatewayRollout(input: {
  nodes: readonly HaNodeState[];
  releaseVersion: string;
  pauseNewTasks: () => Promise<void>;
  resumeNewTasks: () => Promise<void>;
  upgradeNode: (nodeId: string) => Promise<void>;
  probeNode: (nodeId: string) => Promise<boolean>;
  switchLeader: (nodeId: string) => Promise<void>;
  rollbackNode: (nodeId: string) => Promise<void>;
}): Promise<ExecuteRolloutResult> {
  const plan = planGatewayRollout(input.nodes);
  if (!plan.ok) return { ok: false, code: plan.code, completed: [], rolledBack: false };

  const completed: RolloutStep[] = [];
  const upgraded: string[] = [];
  let stage: RolloutFailureCode = "upgrade_rollout_upgrade_failed";
  try {
    await input.pauseNewTasks();
    completed.push({ action: "pause_new_tasks" });
    for (const step of plan.steps) {
      if (step.action === "upgrade_node" && step.nodeId) {
        stage = "upgrade_rollout_upgrade_failed";
        await input.upgradeNode(step.nodeId);
        upgraded.push(step.nodeId);
      } else if (step.action === "probe_node" && step.nodeId) {
        stage = "upgrade_rollout_probe_failed";
        if (!await input.probeNode(step.nodeId)) throw rolloutError(stage);
      } else if (step.action === "switch_leader" && step.nodeId) {
        stage = "upgrade_rollout_switch_failed";
        await input.switchLeader(step.nodeId);
      } else if (step.action === "probe_all") {
        stage = "upgrade_rollout_probe_failed";
        for (const node of input.nodes) {
          if (!await input.probeNode(node.nodeId)) throw rolloutError(stage);
        }
      } else if (step.action === "resume_new_tasks") {
        await input.resumeNewTasks();
      }
      completed.push(step);
    }
    return { ok: true, completed, rolledBack: false };
  } catch {
    for (const nodeId of [...upgraded].reverse()) {
      await input.rollbackNode(nodeId).catch(() => undefined);
    }
    await input.resumeNewTasks().catch(() => undefined);
    return { ok: false, code: stage, completed, rolledBack: true };
  }
}

function rolloutError(code: string): Error & { code: string } {
  return Object.assign(new Error(code), { code });
}
