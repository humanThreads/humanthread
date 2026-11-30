import { z } from "zod";

const reference = z.string().trim().min(1).max(191);
const digest = z.string().regex(/^[a-f0-9]{32}$/u);
const modelPolicy = z.object({
  provider: reference,
  model: reference,
  siteId: digest.optional(),
  reasoningEffort: z.string().trim().min(1).max(64).optional(),
  fallback: z.literal("compatible_channel_only"),
}).strict();

/**
 * 智能团队执行尝试合同。Loop 字段被 strict schema 明确拒绝；网关只按
 * attemptId + leaseGeneration 识别工作，不再把 taskId 当作执行主键。
 */
export const smartTeamExecutionAssignmentSchema = z.object({
  schemaVersion: z.literal(1),
  attemptId: digest,
  requestId: digest,
  taskId: reference,
  projectId: reference,
  projectSlug: reference,
  capabilityId: digest,
  capabilityVersionId: digest,
  attemptNo: z.number().int().positive(),
  leaseGeneration: z.number().int().positive(),
  objective: z.string().trim().min(1).max(8_000),
  prompt: z.string().trim().min(1).max(200_000),
  expectedArtifact: z.record(z.string(), z.unknown()).optional(),
  modelPolicy,
  resources: z.object({
    cpu: z.number().positive(),
    memoryMb: z.number().int().positive(),
    diskMb: z.number().int().positive(),
    network: z.enum(["none", "allowlisted", "internet"]),
  }).strict(),
  idempotencyKey: reference,
  /** 多轮执行计划：负责人规划后由网关生成，Worker 按序驱动。 */
  turns: z.array(z.object({
    id: z.string().trim().min(1).max(96),
    kind: z.enum(["lead_plan", "role", "lead_summary"]),
    prompt: z.string().min(1).max(200_000),
    roleKey: z.string().trim().min(1).max(96).optional(),
    roleName: z.string().trim().min(1).max(191).optional(),
  }).strict()).max(16).optional(),
  /** 会话附件内容（base64），Worker 落盘后智能员工可直接读。 */
  attachmentContents: z.array(z.object({
    name: z.string().trim().min(1).max(191),
    mimeType: z.string().trim().max(191),
    contentBase64: z.string().min(1),
  }).strict()).max(20).optional(),
}).strict();

export type SmartTeamExecutionAssignment = z.infer<typeof smartTeamExecutionAssignmentSchema>;

export class SmartTeamAssignmentError extends Error {
  readonly code = "smart_team_assignment_invalid";
  constructor(message: string) { super(message); this.name = "SmartTeamAssignmentError"; }
}

export function parseSmartTeamExecutionAssignment(value: unknown): SmartTeamExecutionAssignment {
  const parsed = smartTeamExecutionAssignmentSchema.safeParse(value);
  if (!parsed.success) throw new SmartTeamAssignmentError("智能团队执行尝试合同无效");
  return parsed.data;
}

export function smartTeamLeaseIdentity(assignment: Pick<SmartTeamExecutionAssignment, "attemptId" | "leaseGeneration">): string {
  return `${assignment.attemptId}:${assignment.leaseGeneration}`;
}
