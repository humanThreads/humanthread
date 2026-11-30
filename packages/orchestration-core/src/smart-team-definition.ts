export type SmartTeamRoleKind = "human" | "agent";
export type SmartTeamStepKind = "human" | "agent" | "gate" | "platform" | "handoff";

export interface SmartTeamRole {
  key: string;
  name: string;
  kind: SmartTeamRoleKind;
  memberIds: string[];
  /**
   * 该角色可用的模型引用，按书写顺序表达优先级：执行时取第一个可用的。
   * 仅 agent 角色可声明；留空表示沿用团队/项目默认模型。
   */
  modelRefs?: string[];
}

/** 按优先级顺序返回首个可用模型；没有可用项时返回 null。 */
export function resolveRoleModel(
  modelRefs: readonly string[] | undefined,
  available: ReadonlySet<string>,
): string | null {
  if (!modelRefs?.length) return null;
  for (const ref of modelRefs) if (available.has(ref)) return ref;
  return null;
}

export interface SmartTeamStep {
  key: string;
  name: string;
  kind: SmartTeamStepKind;
  roleKey?: string;
  finalAcceptance?: true;
  dependsOn: string[];
  inputs: string[];
  outputs: string[];
}

export interface SmartTeamDefinition {
  name: string;
  roles: SmartTeamRole[];
  steps: SmartTeamStep[];
  /**
   * 团队负责人（主会话）：一个智能体成员 id，与 roles 分离。
   *
   * 负责人承接不属于任何角色的通用问题，并把涉及多角色的工作拆解分发；
   * 人类负责人仍保留审批与兜底。
   */
  leadAgentId?: string;
}

interface PublishedDefinition {
  readonly name: string;
  /** 团队负责人（主会话）；冻结进发布版本。 */
  readonly leadAgentId?: string;
  readonly roles: readonly (Readonly<Omit<SmartTeamRole, "memberIds" | "modelRefs">> & {
    readonly memberIds: readonly string[];
    /** 发布版本固化角色模型优先级，在途任务按派发时绑定版本执行。 */
    readonly modelRefs?: readonly string[];
  })[];
  readonly steps: readonly (Readonly<Omit<SmartTeamStep, "dependsOn" | "inputs" | "outputs">> & {
    readonly dependsOn: readonly string[];
    readonly inputs: readonly string[];
    readonly outputs: readonly string[];
  })[];
}

export interface SmartTeamPublishPolicy {
  /** Resolved from active, eligible members of the target project, not from the request. */
  eligibleHumanIds: ReadonlySet<string>;
  /** Resolved from active project execution bindings that passed readiness checks. */
  readyExecutorIds: ReadonlySet<string>;
}

export interface SmartTeamDefinitionIssue {
  code: "invalid_name" | "definition_too_large" | "empty_workflow" | "invalid_role" | "duplicate_role" |
    "invalid_step" | "duplicate_step" | "duplicate_dependency" | "unknown_dependency" | "missing_input" |
    "duplicate_output" | "cycle" | "disconnected" | "wrong_role_kind" | "unexpected_step_role" |
    "missing_approver" | "missing_human_assignee" | "executor_not_configured" | "missing_final_acceptance" |
    "invalid_handoff" | "bypasses_final_acceptance" | "duplicate_model_ref" | "invalid_model_ref" |
    "invalid_lead_agent";
  stepKey?: string;
  roleKey?: string;
  value?: string;
}

const isName = (value: string) => value.trim().length > 0 && value.trim().length <= 100;
const isKey = (key: string) => /^[a-z][a-z0-9-]{0,63}$/.test(key);

function reachable(start: string, edges: ReadonlyMap<string, readonly string[]>): Set<string> {
  const visited = new Set<string>();
  const queue = [start];
  for (let index = 0; index < queue.length; index++) {
    const key = queue[index]!;
    if (visited.has(key)) continue;
    visited.add(key);
    queue.push(...(edges.get(key) ?? []));
  }
  visited.delete(start);
  return visited;
}

export function validateSmartTeamDefinition(definition: SmartTeamDefinition, policy: SmartTeamPublishPolicy): SmartTeamDefinitionIssue[] {
  const issues: SmartTeamDefinitionIssue[] = [];
  // 负责人必须是就绪的智能体：人类成员走审批/兜底，不承担日常承接。
  if (definition.leadAgentId !== undefined
    && !policy.readyExecutorIds.has(definition.leadAgentId)) {
    issues.push({ code: "invalid_lead_agent" });
  }
  if (!isName(definition.name)) issues.push({ code: "invalid_name" });
  if (definition.steps.length > 128 || definition.roles.length > 64 ||
    definition.roles.some((role) => role.memberIds.length > 128) ||
    definition.steps.some((step) => Math.max(step.dependsOn.length, step.inputs.length, step.outputs.length) > 128)) {
    return [...issues, { code: "definition_too_large" }];
  }
  if (!definition.steps.length) return [...issues, { code: "empty_workflow" }];
  for (const role of definition.roles) {
    const refs = role.modelRefs;
    if (refs === undefined) continue;
    if (!Array.isArray(refs) || refs.some((ref) => typeof ref !== "string" || ref.trim().length === 0 || ref.length > 191)) {
      issues.push({ code: "invalid_model_ref", roleKey: role.key });
      continue;
    }
    // 人工作业不消费模型，声明模型说明配置错了。
    if (role.kind === "human") {
      issues.push({ code: "invalid_model_ref", roleKey: role.key });
      continue;
    }
    if (new Set(refs).size !== refs.length) {
      issues.push({ code: "duplicate_model_ref", roleKey: role.key });
    }
  }

  const roles = new Map<string, SmartTeamRole>();
  for (const role of definition.roles) {
    if (!isKey(role.key) || !isName(role.name)) issues.push({ code: "invalid_role", roleKey: role.key });
    if (roles.has(role.key)) issues.push({ code: "duplicate_role", roleKey: role.key });
    else roles.set(role.key, role);
  }

  const steps = new Map<string, SmartTeamStep>();
  const producers = new Map<string, string>();
  for (const step of definition.steps) {
    if (!isKey(step.key) || !isName(step.name) || ![...step.inputs, ...step.outputs].every(isKey)) {
      issues.push({ code: "invalid_step", stepKey: step.key });
    }
    if (steps.has(step.key)) issues.push({ code: "duplicate_step", stepKey: step.key });
    else steps.set(step.key, step);
    const role = step.roleKey ? roles.get(step.roleKey) : undefined;
    const expected = step.kind === "gate" ? "human" : step.kind;
    if (expected === "human" || expected === "agent") {
      if (!role || role.kind !== expected) {
        issues.push({ code: "wrong_role_kind", stepKey: step.key, ...(step.roleKey && { roleKey: step.roleKey }) });
      } else if (!(role.memberIds.some((id) => (expected === "human" ? policy.eligibleHumanIds : policy.readyExecutorIds).has(id)))) {
        const code = step.kind === "gate" ? "missing_approver" : step.kind === "human" ? "missing_human_assignee" : "executor_not_configured";
        issues.push({ code, stepKey: step.key, roleKey: role.key });
      }
    } else if (step.roleKey) {
      issues.push({ code: "unexpected_step_role", stepKey: step.key, roleKey: step.roleKey });
    }
    for (const output of step.outputs) {
      if (producers.has(output)) issues.push({ code: "duplicate_output", stepKey: step.key, value: output });
      else producers.set(output, step.key);
    }
  }

  const upstream = new Map<string, string[]>();
  const downstream = new Map([...steps.keys()].map((key) => [key, [] as string[]]));
  for (const step of steps.values()) {
    const valid = new Set<string>();
    for (const dep of step.dependsOn) {
      if (!steps.has(dep)) issues.push({ code: "unknown_dependency", stepKey: step.key, value: dep });
      else if (valid.has(dep)) issues.push({ code: "duplicate_dependency", stepKey: step.key, value: dep });
      else {
        valid.add(dep);
        downstream.get(dep)!.push(step.key);
      }
    }
    upstream.set(step.key, [...valid]);
  }

  const indegree = new Map([...upstream].map(([key, parents]) => [key, parents.length]));
  const ready = [...indegree].filter(([, count]) => count === 0).map(([key]) => key);
  for (let index = 0; index < ready.length; index++) {
    for (const child of downstream.get(ready[index]!)!) {
      const count = indegree.get(child)! - 1;
      indegree.set(child, count);
      if (!count) ready.push(child);
    }
  }
  if (ready.length !== steps.size) issues.push({ code: "cycle" });

  const first = steps.keys().next().value!;
  const undirected = new Map([...upstream].map(([key, parents]) => [key, [...parents, ...downstream.get(key)!]]));
  if (reachable(first, undirected).size + 1 !== steps.size) issues.push({ code: "disconnected" });

  const finals = [...steps.values()].filter((step) => step.finalAcceptance);
  const [candidate] = finals;
  const final = finals.length === 1 && candidate?.kind === "gate" && candidate.inputs.length ? candidate : undefined;
  if (!final) issues.push({ code: "missing_final_acceptance" });
  for (const step of steps.values()) {
    const ancestors = reachable(step.key, upstream);
    for (const input of new Set(step.inputs)) {
      const producer = producers.get(input);
      if (!producer || !ancestors.has(producer)) issues.push({ code: "missing_input", stepKey: step.key, value: input });
    }
    const children = downstream.get(step.key)!;
    if (step.kind === "handoff" && (!final || children.length || step.dependsOn.length !== 1 || step.dependsOn[0] !== final.key || step.outputs.length || step.inputs.length)) {
      issues.push({ code: "invalid_handoff", stepKey: step.key });
    }
    if (final && step.key !== final.key) {
      if (ancestors.has(final.key) && step.kind !== "handoff") issues.push({ code: "invalid_handoff", stepKey: step.key });
      if (!children.length && !ancestors.has(final.key)) issues.push({ code: "bypasses_final_acceptance", stepKey: step.key });
    }
  }
  return issues;
}

export type SmartTeamPublishResult =
  | Readonly<{ ok: true; version: number; sourceRevision: number; definition: PublishedDefinition }>
  | { ok: false; code: "forbidden" | "stale_revision" }
  | { ok: false; code: "invalid_definition"; issues: SmartTeamDefinitionIssue[] };

export function publishSmartTeamDefinition(input: {
  definition: SmartTeamDefinition;
  revision: number;
  expectedRevision: number;
  lastPublishedVersion: number;
  mayManageProject: boolean;
  policy: SmartTeamPublishPolicy;
}): SmartTeamPublishResult {
  if (!input.mayManageProject) return { ok: false, code: "forbidden" };
  if (input.revision !== input.expectedRevision) return { ok: false, code: "stale_revision" };
  const issues = validateSmartTeamDefinition(input.definition, input.policy);
  if (issues.length) return { ok: false, code: "invalid_definition", issues };
  const definition = Object.freeze({
    name: input.definition.name.trim(),
    ...(input.definition.leadAgentId ? { leadAgentId: input.definition.leadAgentId } : {}),
    roles: Object.freeze(input.definition.roles.map((role) =>
      Object.freeze({ ...role, memberIds: Object.freeze([...new Set(role.memberIds)]) }))),
    steps: Object.freeze(input.definition.steps.map((step) =>
      Object.freeze({ ...step, dependsOn: Object.freeze([...step.dependsOn]), inputs: Object.freeze([...step.inputs]), outputs: Object.freeze([...step.outputs]) }))),
  });
  return Object.freeze({ ok: true, version: input.lastPublishedVersion + 1, sourceRevision: input.revision, definition });
}
