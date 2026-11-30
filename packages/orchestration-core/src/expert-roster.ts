import { createHash } from "node:crypto";

export type ExpertRosterRoleKind = "human" | "expert";
export type ExpertRosterAcceptanceMode = "human" | "hybrid";

export interface ExpertRosterRole {
  key: string;
  name: string;
  kind: ExpertRosterRoleKind;
  memberIds: string[];
  capabilityVersionDigests: string[];
}

export interface ExpertRosterAcceptance {
  mode: ExpertRosterAcceptanceMode;
  humanRoleKeys: string[];
  evidenceKeys: string[];
}

export interface ExpertTeamRosterDefinition {
  name: string;
  roles: ExpertRosterRole[];
  acceptance: ExpertRosterAcceptance;
  sourceSmartTeamDefinitionDigest?: string;
}

export interface ExpertRosterTemplateRole {
  key: string;
  name: string;
  kind: ExpertRosterRoleKind;
}

export interface ExpertRosterTemplate {
  id: string;
  category: string;
  name: string;
  description: string;
  recommendedRoles: ExpertRosterTemplateRole[];
  questions: string[];
  evidenceKeys: string[];
}

export type ExpertRosterIssueCode =
  | "invalid_name"
  | "no_roles"
  | "duplicate_role"
  | "invalid_role"
  | "invalid_member_id"
  | "duplicate_member"
  | "invalid_capability_digest"
  | "duplicate_capability"
  | "invalid_acceptance_mode"
  | "missing_acceptance_human_role"
  | "unknown_acceptance_role"
  | "acceptance_role_not_human"
  | "missing_evidence"
  | "duplicate_evidence"
  | "invalid_source_digest";

export interface ExpertRosterIssue {
  code: ExpertRosterIssueCode;
  roleKey?: string;
  key?: string;
}

export type ExpertRosterReadinessCode =
  | "missing_human"
  | "missing_capability"
  | "capability_not_ready"
  | "acceptance_role_missing"
  | "missing_evidence";

export interface ExpertRosterReadinessReason {
  code: ExpertRosterReadinessCode;
  roleKey?: string;
  capabilityVersionDigest?: string;
}

export type ExpertRosterErrorCode =
  | "template_not_found"
  | "role_not_found"
  | "role_kind_mismatch"
  | "invalid_assignment";

export class ExpertRosterError extends Error {
  readonly code: ExpertRosterErrorCode;

  constructor(code: ExpertRosterErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "ExpertRosterError";
    this.code = code;
  }
}

const template = (input: ExpertRosterTemplate): ExpertRosterTemplate => input;

const templates: readonly ExpertRosterTemplate[] = [
  template({
    id: "saas", category: "研发", name: "SaaS 研发团队", description: "按需邀请产品、架构、开发、测试和评审专家，负责人验收。",
    recommendedRoles: [
      { key: "product", name: "产品专家", kind: "expert" }, { key: "architect", name: "架构专家", kind: "expert" },
      { key: "developer", name: "开发专家", kind: "expert" }, { key: "tester", name: "测试专家", kind: "expert" },
      { key: "reviewer", name: "独立评审专家", kind: "expert" }, { key: "owner", name: "负责人", kind: "human" },
    ],
    questions: ["这次交付改变哪个用户指标？", "哪些证据能独立证明需求已被满足？", "回滚边界和失败处理是什么？"],
    evidenceKeys: ["requirements", "design-review", "test-report", "independent-review", "acceptance-record"],
  }),
  template({
    id: "ecommerce", category: "电商", name: "电商运营团队", description: "围绕选品、素材、投放与复盘按需协作，店长负责验收。",
    recommendedRoles: [
      { key: "merchandising", name: "选品专家", kind: "expert" }, { key: "copywriter", name: "文案专家", kind: "expert" },
      { key: "designer", name: "设计专家", kind: "expert" }, { key: "campaign", name: "投放专家", kind: "expert" },
      { key: "analyst", name: "经营分析专家", kind: "expert" }, { key: "checker", name: "商品核验专家", kind: "expert" },
      { key: "manager", name: "店长", kind: "human" },
    ],
    questions: ["本次活动的目标与预算上限是什么？", "商品素材与授权范围是否核验？", "复盘统计窗口和口径是什么？"],
    evidenceKeys: ["campaign-brief", "listing-package", "channel-receipt", "campaign-retrospective", "acceptance-record"],
  }),
  template({
    id: "content", category: "内容", name: "内容营销团队", description: "选题、撰稿、视觉、审核与分发按需邀请，主编负责验收。",
    recommendedRoles: [
      { key: "planner", name: "策划专家", kind: "expert" }, { key: "writer", name: "撰稿专家", kind: "expert" },
      { key: "designer", name: "视觉专家", kind: "expert" }, { key: "reviewer", name: "审核专家", kind: "expert" },
      { key: "distributor", name: "分发专家", kind: "expert" }, { key: "editor", name: "主编", kind: "human" },
    ],
    questions: ["目标读者与选题角度是什么？", "事实与素材授权如何核验？", "各渠道版本与排期是什么？"],
    evidenceKeys: ["topic-proposal", "manuscript", "editorial-review", "distribution-plan", "acceptance-record"],
  }),
  template({
    id: "analytics", category: "数据", name: "数据分析团队", description: "口径、取数、清洗、分析与可视化按需协作，业务方验收。",
    recommendedRoles: [
      { key: "extractor", name: "取数专家", kind: "expert" }, { key: "cleaner", name: "清洗专家", kind: "expert" },
      { key: "analyst", name: "分析专家", kind: "expert" }, { key: "visualizer", name: "可视化专家", kind: "expert" },
      { key: "owner", name: "业务方", kind: "human" },
    ],
    questions: ["指标口径和数据范围是什么？", "数据来源与权限是否明确？", "结论的适用边界和局限是什么？"],
    evidenceKeys: ["metric-spec", "data-snapshot", "quality-notes", "analysis-report", "acceptance-record"],
  }),
  template({
    id: "support", category: "客服", name: "客户成功团队", description: "工单分类、知识检索、回复与升级按需协作，负责人验收。",
    recommendedRoles: [
      { key: "support", name: "客服专家", kind: "expert" }, { key: "knowledge", name: "知识库专家", kind: "expert" },
      { key: "escalation", name: "升级处理专家", kind: "expert" }, { key: "owner", name: "负责人", kind: "human" },
    ],
    questions: ["客户问题归类与优先级是什么？", "引用了哪些知识库和版本？", "哪些情况必须升级给负责人？"],
    evidenceKeys: ["ticket-summary", "knowledge-reference", "reply-draft", "escalation-record", "acceptance-record"],
  }),
  template({
    id: "manufacturing", category: "制造", name: "制造工艺团队", description: "图纸、BOM、工艺与质量核验按需协作，负责人验收。",
    recommendedRoles: [
      { key: "process", name: "工艺专家", kind: "expert" }, { key: "bom", name: "BOM 专家", kind: "expert" },
      { key: "quality", name: "质量专家", kind: "expert" }, { key: "documentation", name: "文档专家", kind: "expert" },
      { key: "owner", name: "负责人", kind: "human" },
    ],
    questions: ["图纸与 BOM 的版本是什么？", "关键工艺参数和可制造性风险是什么？", "质量核验和变更会签要求是什么？"],
    evidenceKeys: ["drawing-package", "bom-check", "process-review", "quality-record", "acceptance-record"],
  }),
];

const isKey = (value: unknown): value is string => typeof value === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(value);
const isText = (value: unknown, max: number): value is string => typeof value === "string" && value.trim().length > 0 && value.trim().length <= max;
const isDigest = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{32}$/.test(value);

export function listExpertRosterTemplates(): readonly ExpertRosterTemplate[] {
  return templates;
}

export function createExpertRosterFromTemplate(
  templateId: string,
  options: { name?: string; sourceSmartTeamDefinitionDigest?: string } = {},
): ExpertTeamRosterDefinition {
  const selected = templates.find((item) => item.id === templateId);
  if (!selected) throw new ExpertRosterError("template_not_found", "找不到行业团队模板");
  const name = options.name?.trim() || `${selected.name}名册`;
  if (!isText(name, 100)) throw new ExpertRosterError("invalid_assignment", "团队名册名称无效");
  if (options.sourceSmartTeamDefinitionDigest !== undefined && !isDigest(options.sourceSmartTeamDefinitionDigest)) {
    throw new ExpertRosterError("invalid_assignment", "旧智能团队摘要无效");
  }
  return {
    name,
    roles: selected.recommendedRoles.map((role) => ({
      key: role.key, name: role.name, kind: role.kind, memberIds: [], capabilityVersionDigests: [],
    })),
    acceptance: {
      mode: "human",
      humanRoleKeys: selected.recommendedRoles.filter((role) => role.kind === "human").map((role) => role.key),
      evidenceKeys: [...selected.evidenceKeys],
    },
    ...(options.sourceSmartTeamDefinitionDigest ? { sourceSmartTeamDefinitionDigest: options.sourceSmartTeamDefinitionDigest } : {}),
  };
}

export function validateRosterDefinition(definition: ExpertTeamRosterDefinition): ExpertRosterIssue[] {
  const issues: ExpertRosterIssue[] = [];
  if (!isText(definition.name, 100)) issues.push({ code: "invalid_name" });
  if (!definition.roles.length) issues.push({ code: "no_roles" });
  const roles = new Map<string, ExpertRosterRole>();
  for (const role of definition.roles) {
    if (!isKey(role.key) || !isText(role.name, 100) || (role.kind !== "human" && role.kind !== "expert")) {
      issues.push({ code: "invalid_role", roleKey: role.key });
      continue;
    }
    if (roles.has(role.key)) issues.push({ code: "duplicate_role", roleKey: role.key });
    else roles.set(role.key, role);
    const members = new Set<string>();
    for (const memberId of role.memberIds) {
      if (!isText(memberId, 96)) issues.push({ code: "invalid_member_id", roleKey: role.key });
      else if (members.has(memberId)) issues.push({ code: "duplicate_member", roleKey: role.key });
      else members.add(memberId);
    }
    const capabilities = new Set<string>();
    for (const capability of role.capabilityVersionDigests) {
      if (!isDigest(capability)) issues.push({ code: "invalid_capability_digest", roleKey: role.key });
      else if (capabilities.has(capability)) issues.push({ code: "duplicate_capability", roleKey: role.key });
      else capabilities.add(capability);
    }
  }
  if (definition.acceptance.mode !== "human" && definition.acceptance.mode !== "hybrid") {
    issues.push({ code: "invalid_acceptance_mode" });
  }
  if (!definition.acceptance.humanRoleKeys.length) issues.push({ code: "missing_acceptance_human_role" });
  for (const key of definition.acceptance.humanRoleKeys) {
    const role = roles.get(key);
    if (!role) issues.push({ code: "unknown_acceptance_role", roleKey: key });
    else if (role.kind !== "human") issues.push({ code: "acceptance_role_not_human", roleKey: key });
  }
  if (!definition.acceptance.evidenceKeys.length) issues.push({ code: "missing_evidence" });
  const evidence = new Set<string>();
  for (const key of definition.acceptance.evidenceKeys) {
    if (!isKey(key)) issues.push({ code: "missing_evidence", key });
    else if (evidence.has(key)) issues.push({ code: "duplicate_evidence", key });
    else evidence.add(key);
  }
  if (definition.sourceSmartTeamDefinitionDigest !== undefined && !isDigest(definition.sourceSmartTeamDefinitionDigest)) {
    issues.push({ code: "invalid_source_digest" });
  }
  return issues;
}

function roleFor(definition: ExpertTeamRosterDefinition, roleKey: string): ExpertRosterRole {
  const role = definition.roles.find((item) => item.key === roleKey);
  if (!role) throw new ExpertRosterError("role_not_found", "名册岗位不存在");
  return role;
}

export function assignRosterMember(
  definition: ExpertTeamRosterDefinition,
  input: { roleKey: string; memberId: string },
): ExpertTeamRosterDefinition {
  const role = roleFor(definition, input.roleKey);
  if (role.kind !== "human") throw new ExpertRosterError("role_kind_mismatch", "只有人类岗位可以绑定成员");
  if (!isText(input.memberId, 96)) throw new ExpertRosterError("invalid_assignment", "成员标识无效");
  return {
    ...definition,
    roles: definition.roles.map((item) => item.key === role.key
      ? { ...item, memberIds: [...new Set([...item.memberIds, input.memberId])] }
      : item),
  };
}

export function unassignRosterMember(
  definition: ExpertTeamRosterDefinition,
  input: { roleKey: string; memberId: string },
): ExpertTeamRosterDefinition {
  const role = roleFor(definition, input.roleKey);
  if (role.kind !== "human") throw new ExpertRosterError("role_kind_mismatch", "只有人类岗位可以解绑成员");
  return {
    ...definition,
    roles: definition.roles.map((item) => item.key === role.key
      ? { ...item, memberIds: item.memberIds.filter((memberId) => memberId !== input.memberId) }
      : item),
  };
}

export function assignRosterCapability(
  definition: ExpertTeamRosterDefinition,
  input: { roleKey: string; capabilityVersionDigest: string },
): ExpertTeamRosterDefinition {
  const role = roleFor(definition, input.roleKey);
  if (role.kind !== "expert") throw new ExpertRosterError("role_kind_mismatch", "只有专家岗位可以绑定能力");
  if (!isDigest(input.capabilityVersionDigest)) throw new ExpertRosterError("invalid_assignment", "能力版本摘要无效");
  return {
    ...definition,
    roles: definition.roles.map((item) => item.key === role.key
      ? { ...item, capabilityVersionDigests: [...new Set([...item.capabilityVersionDigests, input.capabilityVersionDigest])] }
      : item),
  };
}

export function unassignRosterCapability(
  definition: ExpertTeamRosterDefinition,
  input: { roleKey: string; capabilityVersionDigest: string },
): ExpertTeamRosterDefinition {
  const role = roleFor(definition, input.roleKey);
  if (role.kind !== "expert") throw new ExpertRosterError("role_kind_mismatch", "只有专家岗位可以解绑能力");
  return {
    ...definition,
    roles: definition.roles.map((item) => item.key === role.key
      ? { ...item, capabilityVersionDigests: item.capabilityVersionDigests.filter((digest) => digest !== input.capabilityVersionDigest) }
      : item),
  };
}

export function resolveRosterReadiness(
  definition: ExpertTeamRosterDefinition,
  input: {
    readyHumanIds: ReadonlySet<string>;
    capabilityReadiness: ReadonlyMap<string, { ready: boolean; reason?: string }>;
  },
): { ready: boolean; reasons: ExpertRosterReadinessReason[] } {
  const reasons: ExpertRosterReadinessReason[] = [];
  const readyHumanRoles = new Set<string>();
  for (const role of definition.roles) {
    if (role.kind === "human") {
      if (!role.memberIds.some((memberId) => input.readyHumanIds.has(memberId))) {
        reasons.push({ code: "missing_human", roleKey: role.key });
      } else {
        readyHumanRoles.add(role.key);
      }
      continue;
    }
    if (!role.capabilityVersionDigests.length) {
      reasons.push({ code: "missing_capability", roleKey: role.key });
      continue;
    }
    let roleReady = false;
    for (const digest of role.capabilityVersionDigests) {
      const readiness = input.capabilityReadiness.get(digest);
      if (readiness?.ready) roleReady = true;
      else reasons.push({ code: "capability_not_ready", roleKey: role.key, capabilityVersionDigest: digest });
    }
    if (!roleReady) continue;
    // Keep the reason list focused on the first blocked capability per role.
    for (let index = reasons.length - 1; index >= 0; index -= 1) {
      const item = reasons[index]!;
      if (item.code === "capability_not_ready" && item.roleKey === role.key) reasons.splice(index, 1);
    }
  }
  for (const roleKey of definition.acceptance.humanRoleKeys) {
    if (!readyHumanRoles.has(roleKey)) reasons.push({ code: "acceptance_role_missing", roleKey });
  }
  if (!definition.acceptance.evidenceKeys.length) reasons.push({ code: "missing_evidence" });
  return { ready: reasons.length === 0, reasons };
}

export interface ExpertRosterVersionSnapshot {
  rosterId: string;
  version: number;
  definition: ExpertTeamRosterDefinition;
  checksum: string;
  publishedAt: string;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function publishRosterVersion(input: {
  rosterId: string;
  version: number;
  definition: ExpertTeamRosterDefinition;
  publishedAt: string;
}): ExpertRosterVersionSnapshot {
  if (!isDigest(input.rosterId)) throw new ExpertRosterError("invalid_assignment", "名册标识无效");
  if (!Number.isInteger(input.version) || input.version < 1) throw new ExpertRosterError("invalid_assignment", "名册版本号无效");
  if (Number.isNaN(Date.parse(input.publishedAt))) throw new ExpertRosterError("invalid_assignment", "发布时间无效");
  if (validateRosterDefinition(input.definition).length) throw new ExpertRosterError("invalid_assignment", "名册定义未通过发布校验");
  const frozen = structuredClone(input.definition);
  const checksum = createHash("sha256").update(canonicalJson({
    rosterId: input.rosterId, version: input.version, definition: frozen,
  })).digest("hex");
  return { rosterId: input.rosterId, version: input.version, definition: frozen, checksum, publishedAt: input.publishedAt };
}
