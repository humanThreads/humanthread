import { describe, expect, it, vi } from "vitest";

import { executeGatewayRollout, planGatewayRollout } from "./rollout";
import type { HaNodeState } from "./preflight";

const leader: HaNodeState = { nodeId: "a".repeat(32), version: "1.3.0", healthy: true, leader: true };
const standby: HaNodeState = { nodeId: "b".repeat(32), version: "1.3.0", healthy: true, leader: false };

describe("gateway rollout", () => {
  it("plans standby upgrade, leader switch, previous leader upgrade and full probe", () => {
    const plan = planGatewayRollout([leader, standby]);
    expect(plan).toMatchObject({ ok: true });
    if (!plan.ok) return;
    expect(plan.steps.map((step) => step.action)).toEqual([
      "pause_new_tasks",
      "upgrade_node",
      "probe_node",
      "switch_leader",
      "upgrade_node",
      "probe_node",
      "probe_all",
      "resume_new_tasks",
    ]);
    expect(plan.steps[1]).toMatchObject({ nodeId: standby.nodeId });
    expect(plan.steps[4]).toMatchObject({ nodeId: leader.nodeId });
  });

  it("rejects a topology without exactly one leader or without a standby", () => {
    expect(planGatewayRollout([{ ...leader, leader: false }, standby]))
      .toMatchObject({ ok: false, code: "upgrade_ha_topology_invalid" });
    expect(planGatewayRollout([leader]))
      .toMatchObject({ ok: false, code: "upgrade_ha_topology_invalid" });
  });

  it("pauses new tasks, upgrades in order and resumes once when every probe passes", async () => {
    const order: string[] = [];
    const result = await executeGatewayRollout({
      nodes: [leader, standby],
      releaseVersion: "1.4.0",
      pauseNewTasks: async () => { order.push("pause"); },
      resumeNewTasks: async () => { order.push("resume"); },
      upgradeNode: async (nodeId) => { order.push(`upgrade:${nodeId}`); },
      probeNode: async (nodeId) => { order.push(`probe:${nodeId}`); return true; },
      switchLeader: async (nodeId) => { order.push(`switch:${nodeId}`); },
      rollbackNode: vi.fn(async () => undefined),
    });

    expect(result).toMatchObject({ ok: true, rolledBack: false });
    expect(order.filter((entry) => entry === "pause")).toHaveLength(1);
    expect(order.filter((entry) => entry === "resume")).toHaveLength(1);
    expect(order.indexOf(`upgrade:${standby.nodeId}`)).toBeLessThan(order.indexOf(`upgrade:${leader.nodeId}`));
    expect(order.indexOf(`switch:${standby.nodeId}`)).toBeLessThan(order.indexOf(`upgrade:${leader.nodeId}`));
  });

  it("rolls back every upgraded node and resumes tasks when a probe fails", async () => {
    const events: string[] = [];
    const result = await executeGatewayRollout({
      nodes: [leader, standby],
      releaseVersion: "1.4.0",
      pauseNewTasks: async () => { events.push("pause"); },
      resumeNewTasks: async () => { events.push("resume"); },
      upgradeNode: async (nodeId) => { events.push(`upgrade:${nodeId}`); },
      probeNode: async (nodeId) => nodeId === standby.nodeId ? false : true,
      switchLeader: async () => { events.push("switch"); },
      rollbackNode: async (nodeId) => { events.push(`rollback:${nodeId}`); },
    });

    expect(result).toMatchObject({ ok: false, code: "upgrade_rollout_probe_failed", rolledBack: true });
    expect(events).toContain(`rollback:${standby.nodeId}`);
    expect(events[events.length - 1]).toBe("resume");
  });

  it("never leaves new tasks paused when the upgrade handler throws", async () => {
    const resumeNewTasks = vi.fn(async () => undefined);
    const result = await executeGatewayRollout({
      nodes: [leader, standby],
      releaseVersion: "1.4.0",
      pauseNewTasks: async () => undefined,
      resumeNewTasks,
      upgradeNode: async () => { throw new Error("image pull failed"); },
      probeNode: async () => true,
      switchLeader: async () => undefined,
      rollbackNode: async () => undefined,
    });

    expect(result).toMatchObject({ ok: false, code: "upgrade_rollout_upgrade_failed", rolledBack: true });
    expect(resumeNewTasks).toHaveBeenCalledTimes(1);
  });
});
