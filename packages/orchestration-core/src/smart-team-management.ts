import {
  publishSmartTeamDefinition,
  validateSmartTeamDefinition,
  type SmartTeamDefinition,
  type SmartTeamDefinitionIssue,
  type SmartTeamPublishPolicy,
  type SmartTeamPublishResult,
  type SmartTeamRole,
  type SmartTeamStep,
} from "./smart-team-definition";

export interface SmartTeamDraft {
  id: string;
  revision: number;
  publishedVersion: number;
  definition: SmartTeamDefinition;
}

export interface SmartTeamMemberOption {
  id: string;
  kind: "human" | "agent";
  name: string;
  ready: boolean;
}

type Published = Extract<SmartTeamPublishResult, { ok: true }>;
type ProjectPermission = "read" | "manage";
interface ProjectActor { projectId: string; userId: string }

export interface SmartTeamRepository {
  projectPermission(input: ProjectActor): Promise<ProjectPermission | null>;
  list(projectId: string): Promise<SmartTeamDraft[]>;
  find(projectId: string, teamId: string): Promise<SmartTeamDraft | null>;
  create(projectId: string, definition: SmartTeamDefinition): Promise<SmartTeamDraft>;
  save(projectId: string, teamId: string, expectedRevision: number, definition: SmartTeamDefinition): Promise<SmartTeamDraft | null>;
  /** Must compare source revision and last version and insert the immutable snapshot in one transaction. */
  publish(projectId: string, teamId: string, snapshot: Published): Promise<boolean>;
  /** 删除未被运行引用的团队；有历史运行时保留并返回 has_runs。 */
  delete(projectId: string, teamId: string): Promise<"deleted" | "not_found" | "has_runs">;
  /** Choices must be resolved from the project, not from form data or other projects. */
  members(projectId: string): Promise<SmartTeamMemberOption[]>;
}

const codes = {
  forbidden: "没有项目智能团队操作权限",
  not_found: "当前项目中找不到该团队",
  invalid_template: "找不到团队模板",
  invalid_draft: "团队草稿格式不正确或超出限制",
  invalid_member: "角色成员不在当前项目中，或类型与角色不符",
  stale_revision: "团队已被更新，请重新加载后再试",
  invalid_definition: "团队定义未通过发布校验",
  has_runs: "团队已有历史运行，不能删除；请改名或保留",
} as const;

export class SmartTeamManagementError extends Error {
  constructor(readonly code: keyof typeof codes, readonly issues?: SmartTeamDefinitionIssue[]) {
    super(codes[code]);
    this.name = "SmartTeamManagementError";
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isList = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 128 &&
  value.every((item) => typeof item === "string" && item.length <= 128);
const isKey = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 64;
const isText = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0 && value.length <= 100;
const invalidDraft = (): never => { throw new SmartTeamManagementError("invalid_draft"); };

/** Parse a draft without enforcing graph completeness, and retain only modeled properties. */
export function readSmartTeamDraftDefinition(value: unknown): SmartTeamDefinition {
  if (!isObject(value) || !isText(value.name) || !Array.isArray(value.roles) || value.roles.length > 64 ||
      !Array.isArray(value.steps) || value.steps.length > 128) return invalidDraft();
  const roles = value.roles.map((role: unknown): SmartTeamRole => {
    if (!isObject(role) || !isKey(role.key) || !isText(role.name) || (role.kind !== "human" && role.kind !== "agent") ||
        !isList(role.memberIds)) return invalidDraft();
    return { key: role.key, name: role.name.trim(), kind: role.kind, memberIds: [...new Set(role.memberIds)] };
  });
  const steps = value.steps.map((step: unknown): SmartTeamStep => {
    if (!isObject(step) || !isKey(step.key) || !isText(step.name) ||
        (step.kind !== "agent" && step.kind !== "human" && step.kind !== "gate" && step.kind !== "platform" && step.kind !== "handoff") ||
        !isList(step.dependsOn) || !isList(step.inputs) || !isList(step.outputs) ||
        (step.roleKey !== undefined && !isKey(step.roleKey)) || (step.finalAcceptance !== undefined && step.finalAcceptance !== true)) {
      return invalidDraft();
    }
    return { key: step.key, name: step.name.trim(), kind: step.kind,
      ...(step.roleKey && { roleKey: step.roleKey }), ...(step.finalAcceptance && { finalAcceptance: true }),
      dependsOn: [...step.dependsOn], inputs: [...step.inputs], outputs: [...step.outputs] };
  });
  // 负责人可选：老团队没有该字段时保持 undefined。
  const leadAgentId = typeof value.leadAgentId === "string" && value.leadAgentId.trim()
    ? value.leadAgentId.trim()
    : undefined;
  return { name: value.name.trim(), roles, steps, ...(leadAgentId ? { leadAgentId } : {}) };
}

function makePolicy(options: SmartTeamMemberOption[]): SmartTeamPublishPolicy {
  return {
    eligibleHumanIds: new Set(options.filter((o) => o.kind === "human" && o.ready).map((o) => o.id)),
    readyExecutorIds: new Set(options.filter((o) => o.kind === "agent" && o.ready).map((o) => o.id)),
  };
}

export function smartTeamManagement(repo: SmartTeamRepository, getTemplate: (id: string) => SmartTeamDefinition | undefined) {
  async function authorize(input: ProjectActor, write: boolean) {
    const permission = await repo.projectPermission(input);
    if (!permission || (write && permission !== "manage")) throw new SmartTeamManagementError("forbidden");
    return permission;
  }
  async function find(projectId: string, teamId: string) {
    const record = await repo.find(projectId, teamId);
    if (!record) throw new SmartTeamManagementError("not_found");
    return record;
  }
  async function current(input: ProjectActor, teamId: string, expectedRevision: number) {
    const row = await find(input.projectId, teamId);
    if (row.revision !== expectedRevision) throw new SmartTeamManagementError("stale_revision");
    return row;
  }
  return {
    async list(input: ProjectActor) {
      await authorize(input, false);
      return repo.list(input.projectId);
    },
    async get(input: ProjectActor, teamId: string) {
      await authorize(input, false);
      return find(input.projectId, teamId);
    },
    async memberOptions(input: ProjectActor) {
      await authorize(input, true);
      return repo.members(input.projectId);
    },
    async create(input: ProjectActor, request: { name?: string; templateId?: string }) {
      await authorize(input, true);
      const template = request.templateId === undefined ? undefined : getTemplate(request.templateId);
      if (request.templateId !== undefined && !template) throw new SmartTeamManagementError("invalid_template");
      const definition = readSmartTeamDraftDefinition({ ...(template ?? { roles: [], steps: [] }), name: request.name ?? template?.name });
      return repo.create(input.projectId, definition);
    },
    async save(input: ProjectActor, teamId: string, expectedRevision: number, data: unknown) {
      await authorize(input, true);
      await current(input, teamId, expectedRevision);
      const definition = readSmartTeamDraftDefinition(data);
      const members = await repo.members(input.projectId);
      const optionKeys = new Set(members.map((option) => `${option.kind}:${option.id}`));
      if (definition.roles.some((role) => role.memberIds.some((id) => !optionKeys.has(`${role.kind}:${id}`)))) {
        throw new SmartTeamManagementError("invalid_member");
      }
      const result = await repo.save(input.projectId, teamId, expectedRevision, definition);
      if (!result) throw new SmartTeamManagementError("stale_revision");
      return result;
    },
    async preview(input: ProjectActor, teamId: string) {
      await authorize(input, true);
      const row = await find(input.projectId, teamId);
      return validateSmartTeamDefinition(row.definition, makePolicy(await repo.members(input.projectId)));
    },
    async delete(input: ProjectActor, teamId: string, expectedRevision: number) {
      await authorize(input, true);
      await current(input, teamId, expectedRevision);
      const result = await repo.delete(input.projectId, teamId);
      if (result !== "deleted") throw new SmartTeamManagementError(result === "has_runs" ? "has_runs" : "not_found");
      return { teamId };
    },
    async publish(input: ProjectActor, teamId: string, expectedRevision: number): Promise<Published> {
      await authorize(input, true);
      const row = await current(input, teamId, expectedRevision);
      const result = publishSmartTeamDefinition({ definition: row.definition, revision: row.revision, expectedRevision,
        lastPublishedVersion: row.publishedVersion, mayManageProject: true, policy: makePolicy(await repo.members(input.projectId)) });
      if (!result.ok) throw new SmartTeamManagementError(result.code, result.code === "invalid_definition" ? result.issues : undefined);
      if (!await repo.publish(input.projectId, teamId, result)) throw new SmartTeamManagementError("stale_revision");
      return result;
    },
  };
}
