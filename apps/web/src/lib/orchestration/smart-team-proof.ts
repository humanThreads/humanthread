import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { assertCanReadTask, prisma, smartTeamIdentityDigest } from "@humanthread/db";
import { getStorageSettings } from "@/lib/storage/storage-settings";
import { resolveTaskAttachmentStorageRoot } from "@/lib/tasks/task-attachments";

// Smaller than a general attachment: this durable, self-contained proof is stored in one Artifact row.
export const SMART_TEAM_PROOF_BYTES = 128 * 1024;
export const SMART_TEAM_PROOF_TYPE = "smart_team_manual_proof";
export const SMART_TEAM_WORKER_PROOF_TYPE = "smart_team_worker_proof";
export const SMART_TEAM_PROOF_ID = /^(?:st_proof_[a-f0-9]{32}|st_worker_[a-f0-9]{64})$/;
interface AttachmentRow {
  id: string; taskId: string; uploadedById: string; createdAt: Date; originalName: string;
  storageKey: string; mimeType: string; byteSize: bigint;
}
export interface SmartTeamProofDependencies {
  find(attachmentId: string, taskId: string): Promise<AttachmentRow | null>;
  read(storageKey: string, size: number): Promise<Buffer | null>;
}
interface ProofInput {
  projectId: string; taskId: string; userId: string; runId: string; stepKey: string;
  round: number; attempt: number; openedAt: string; key: string; attachmentId: string;
}
const defaults: SmartTeamProofDependencies = {
  find: (id, taskId) => prisma.taskAttachment.findFirst({ where: { id, taskId, deletedAt: null }, select: { id: true, taskId: true, uploadedById: true, createdAt: true,
    originalName: true, storageKey: true, mimeType: true, byteSize: true } }),
  async read(key, size) {
    const settings = await getStorageSettings();
    if (settings && (settings.provider !== "local" || !settings.rootPath)) return null;
    let file;
    try { file = await open(join(settings?.rootPath ?? resolveTaskAttachmentStorageRoot(), key), "r"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size !== size) return null;
      const buffer = Buffer.alloc(size + 1);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      return bytesRead === size ? buffer.subarray(0, bytesRead) : null;
    } finally { await file.close(); }
  },
};

export async function createSmartTeamProof(input: ProofInput, deps: SmartTeamProofDependencies = defaults) {
  const row = await deps.find(input.attachmentId, input.taskId);
  if (!row || row.id !== input.attachmentId || row.taskId !== input.taskId || row.uploadedById !== input.userId ||
    !Number.isFinite(Date.parse(input.openedAt)) || row.createdAt.getTime() < Date.parse(input.openedAt) ||
    row.byteSize < 1n || row.byteSize > BigInt(SMART_TEAM_PROOF_BYTES) || !/^[A-Za-z0-9_:-]+\/[A-Za-z0-9_:-]+$/.test(row.storageKey) ||
    row.storageKey !== `${row.taskId}/${row.id}`) return null;
  // Limit this pilot to simple, explicitly unscanned formats, never inline in downloads.
  if (!["text/plain", "text/csv", "text/markdown", "application/json"].includes(row.mimeType)) return null;
  const body = await deps.read(row.storageKey, Number(row.byteSize));
  if (!body || BigInt(body.length) !== row.byteSize) return null;
  const checksum = createHash("sha256").update(body).digest("hex");
  const id = `st_proof_${smartTeamIdentityDigest("task", JSON.stringify([input.runId, input.stepKey, input.round, input.attempt, input.key, row.id]))}`;
  return { id, taskId: input.taskId, projectId: input.projectId, type: SMART_TEAM_PROOF_TYPE, storageKey: `smart-team-proof/${id}`,
    checksum, byteSize: row.byteSize, mimeType: row.mimeType,
    metadata: { source: "task_attachment", sourceId: row.id, runId: input.runId, stepKey: input.stepKey, key: input.key, round: input.round,
      attempt: input.attempt, originalName: row.originalName, scanStatus: "pending_scan", bytes: body.toString("base64") } };
}

export type SmartTeamProof = NonNullable<Awaited<ReturnType<typeof createSmartTeamProof>>>;
export function readSmartTeamProofBytes(proof: { type: string; metadata: unknown; checksum: string; byteSize: bigint }): Buffer | null {
  if (![SMART_TEAM_PROOF_TYPE, SMART_TEAM_WORKER_PROOF_TYPE].includes(proof.type) || !proof.metadata || typeof proof.metadata !== "object" || !("bytes" in proof.metadata) ||
    typeof proof.metadata.bytes !== "string" || proof.byteSize < 1n || proof.byteSize > BigInt(SMART_TEAM_PROOF_BYTES) ||
    proof.metadata.bytes.length > Math.ceil(SMART_TEAM_PROOF_BYTES / 3) * 4) return null;
  const body = Buffer.from(proof.metadata.bytes, "base64");
  if (body.toString("base64") !== proof.metadata.bytes || BigInt(body.length) !== proof.byteSize ||
    createHash("sha256").update(body).digest("hex") !== proof.checksum) return null;
  return body;
}

export function matchesSmartTeamProofReference(id: string, proof: { type: string; metadata: unknown; checksum: string; byteSize: bigint }, reference: { runId: string; stepKey: string; round: number; attempt: number; key: string }): boolean {
  if (!SMART_TEAM_PROOF_ID.test(id) || proof.type !== (id.startsWith("st_worker_") ? SMART_TEAM_WORKER_PROOF_TYPE : SMART_TEAM_PROOF_TYPE)) return false;
  const meta = proof.metadata;
  return !!meta && typeof meta === "object" && "runId" in meta && meta.runId === reference.runId && "stepKey" in meta && meta.stepKey === reference.stepKey &&
    "round" in meta && meta.round === reference.round && "attempt" in meta && meta.attempt === reference.attempt && "key" in meta && meta.key === reference.key && !!readSmartTeamProofBytes(proof);
}

export async function readSmartTeamProofDownload(userId: string, id: string) {
  if (!SMART_TEAM_PROOF_ID.test(id)) return null;
  const type = id.startsWith("st_worker_") ? SMART_TEAM_WORKER_PROOF_TYPE : SMART_TEAM_PROOF_TYPE;
  const row = await prisma.artifact.findFirst({ where: { id, type },
    select: { type: true, taskId: true, projectId: true, metadata: true, checksum: true, byteSize: true } });
  if (!row?.taskId) return null;
  await assertCanReadTask({ userId, taskId: row.taskId });
  if (!await prisma.task.findFirst({ where: { id: row.taskId, projectId: row.projectId }, select: { id: true } })) return null;
  const body = readSmartTeamProofBytes(row);
  if (!body) return null;
  const meta = row.metadata;
  const name = meta && typeof meta === "object" && "originalName" in meta && typeof meta.originalName === "string" ? meta.originalName : "证据.txt";
  return { body, name };
}
