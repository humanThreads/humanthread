import type { SmartTeamDefinition } from "@humanthread/orchestration-core";

export const manualSmartTeamTrialId = "manual-proof-trial";
export function createManualSmartTeamTrial(): SmartTeamDefinition {
  return {
    name: "人工证据验收（试点）",
    roles: [{ key: "contributor", name: "证据提交人", kind: "human", memberIds: [] }, { key: "reviewer", name: "验收人", kind: "human", memberIds: [] }],
    steps: [
      { key: "deliver-evidence", name: "提交验收证据", kind: "human", roleKey: "contributor", dependsOn: [], inputs: [], outputs: ["manual-proof"] },
      { key: "accept-evidence", name: "验收证据", kind: "gate", roleKey: "reviewer", finalAcceptance: true, dependsOn: ["deliver-evidence"], inputs: ["manual-proof"], outputs: [] },
      { key: "record-handoff", name: "记录交接", kind: "handoff", dependsOn: ["accept-evidence"], inputs: [], outputs: [] },
    ],
  };
}

export function manualTrialRolesAreSeparated(definition: SmartTeamDefinition): boolean {
  const trial = definition.steps.some((node) => node.key === "deliver-evidence" && node.outputs.includes("manual-proof"));
  if (!trial) return true;
  const delivery = definition.steps.find((node) => node.key === "deliver-evidence");
  const final = definition.steps.find((node) => node.finalAcceptance);
  const executors = definition.roles.find((role) => role.key === delivery?.roleKey)?.memberIds ?? [];
  const reviewers = definition.roles.find((role) => role.key === final?.roleKey)?.memberIds ?? [];
  return Boolean(executors.length && reviewers.length && !executors.some((id) => reviewers.includes(id)));
}

export function smartTeamManualTrialEnabled(projectId: string, allowlist = process.env.HUMANTHREAD_SMART_TEAM_MANUAL_TRIAL_PROJECT_IDS): boolean {
  return Boolean(allowlist?.split(",").map((id) => id.trim()).includes(projectId));
}
