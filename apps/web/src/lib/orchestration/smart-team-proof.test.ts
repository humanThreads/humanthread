import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createSmartTeamProof, matchesSmartTeamProofReference, readSmartTeamProofBytes, SMART_TEAM_PROOF_ID, type SmartTeamProofDependencies } from "./smart-team-proof";

const bytes = Buffer.from("这是一份测试环境人工证据");
const input = { projectId: "p1", taskId: "task1", runId: "r1", userId: "u1", stepKey: "deliver", round: 2, attempt: 3,
  openedAt: "2026-11-18T10:00:00Z", key: "report", attachmentId: "attachment-a" };
const row = { id: "attachment-a", taskId: "task1", uploadedById: "u1", createdAt: new Date("2026-11-18T10:10:00Z"), originalName: "测试说明.txt",
  storageKey: "task1/attachment-a", mimeType: "text/plain", byteSize: BigInt(bytes.length) };
const dependencies = (): SmartTeamProofDependencies => ({ find: vi.fn().mockResolvedValue(row), read: vi.fn().mockResolvedValue(bytes) });

describe("智能团队人工证据快照", () => {
  it("可信 Worker 快照使用严格私有 ID，校验字节大小、摘要及内容，不接受未知产物", () => {
    const proof = { type: "smart_team_worker_proof", metadata: { bytes: bytes.toString("base64"), scanStatus: "pending_scan" }, byteSize: BigInt(bytes.length), checksum: createHash("sha256").update(bytes).digest("hex") };
    expect(SMART_TEAM_PROOF_ID.test(`st_worker_${"a".repeat(64)}`)).toBe(true);
    expect(SMART_TEAM_PROOF_ID.test(`st_worker_${"a".repeat(32)}`)).toBe(false);
    expect(readSmartTeamProofBytes(proof)).toEqual(bytes);
    expect(readSmartTeamProofBytes({ ...proof, checksum: "0".repeat(64) })).toBeNull();
    expect(readSmartTeamProofBytes({ ...proof, type: "worker_report" })).toBeNull();
  });
  it("人工门禁重新核对 Worker 证据的运行、键、生产者轮次与类型，阻止跨运行或篡改快照", () => {
    const id = `st_worker_${"a".repeat(64)}`;
    const reference = { runId: "a".repeat(32), stepKey: "prd", round: 1, attempt: 2, key: "prd" };
    const proof = { type: "smart_team_worker_proof", byteSize: BigInt(bytes.length), checksum: createHash("sha256").update(bytes).digest("hex"), metadata: { ...reference, bytes: bytes.toString("base64") } };
    expect(matchesSmartTeamProofReference(id, proof, reference)).toBe(true);
    for (const patch of [{ runId: "b".repeat(32) }, { key: "report" }, { stepKey: "test" }, { round: 2 }, { attempt: 1 }, { bytes: Buffer.from("篡改").toString("base64") }]) {
      expect(matchesSmartTeamProofReference(id, { ...proof, metadata: { ...proof.metadata, ...patch } }, reference)).toBe(false);
    }
    expect(matchesSmartTeamProofReference(id, { ...proof, type: "smart_team_manual_proof" }, reference)).toBe(false);
    expect(matchesSmartTeamProofReference("artifact-arbitrary", proof, reference)).toBe(false);
  });
  it("只允许最近一次执行人提交同任务原始附件，并生成确定性、保留真实字节和摘要的产物", async () => {
    const dep = dependencies();
    const proof = await createSmartTeamProof(input, dep);
    expect(proof?.id).toMatch(/^st_proof_[a-f0-9]{32}$/);
    expect(proof?.checksum).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(proof?.metadata).toMatchObject({ source: "task_attachment", sourceId: row.id, scanStatus: "pending_scan", round: 2, attempt: 3 });
    expect(readSmartTeamProofBytes(proof!)).toEqual(bytes);
    expect(await createSmartTeamProof(input, dependencies())).toEqual(proof);
    expect((await createSmartTeamProof({ ...input, attempt: 4 }, dependencies()))?.id).not.toBe(proof?.id);
  });
  it("改写跨任务、非本人、旧附件或不安全存储 key 都不能读取字节", async () => {
    for (const patch of [{ taskId: "different" }, { uploadedById: "other" }, { createdAt: new Date("2026-11-17") }, { storageKey: "../attachment-a" }]) {
      const dep = dependencies(); vi.mocked(dep.find).mockResolvedValueOnce({ ...row, ...patch });
      await expect(createSmartTeamProof(input, dep)).resolves.toBeNull();
      expect(dep.read).not.toHaveBeenCalled();
    }
  });
  it("文件不可用、大小不符、快照内容被篡改时拒绝", async () => {
    const dep = dependencies(); vi.mocked(dep.read).mockResolvedValueOnce(Buffer.alloc(0));
    await expect(createSmartTeamProof(input, dep)).resolves.toBeNull();
    const proof = (await createSmartTeamProof(input, dependencies()))!;
    expect(readSmartTeamProofBytes({ ...proof, metadata: { ...proof.metadata, bytes: Buffer.from("fake").toString("base64") } })).toBeNull();
    expect(readSmartTeamProofBytes({ ...proof, checksum: "0".repeat(64) })).toBeNull();
    expect(readSmartTeamProofBytes({ ...proof, type: "report" })).toBeNull();
  });
});
