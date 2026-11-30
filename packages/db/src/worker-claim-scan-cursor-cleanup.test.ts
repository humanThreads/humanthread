import { describe, expect, it, vi } from "vitest";
import { cleanupWorkerClaimScanCursors } from "./worker-claim-scan-cursor-cleanup";

const now = new Date("2026-11-08T00:00:00.000Z");
const cutoff = new Date("2026-10-09T00:00:00.000Z");
function fixture() {
  const findMany = vi.fn().mockResolvedValue([]);
  const deleteMany = vi.fn().mockResolvedValue({ count: 0 });
  return { findMany, deleteMany, db: { workerClaimScanCursor: { findMany, deleteMany } } };
}
describe("Worker扫描游标清理", () => {
  it("无效时间零IO，空批不发删除", async () => {
    const state = fixture();
    await expect(cleanupWorkerClaimScanCursors({ now: new Date("invalid"), db: state.db })).rejects.toThrow("Invalid Worker cursor cleanup time");
    expect(state.findMany).not.toHaveBeenCalled();
    expect(await cleanupWorkerClaimScanCursors({ now, db: state.db })).toEqual({ count: 0 });
    expect(state.deleteMany).not.toHaveBeenCalled();
  });
  it("严格30天以前按时间ID排序最多500个，删除重复阈值和版本CAS", async () => {
    const state = fixture();
    state.findMany.mockResolvedValue([{ id: "a".repeat(32), version: 7, updatedAt: new Date("2026-09-01Z") }]);
    await cleanupWorkerClaimScanCursors({ now, db: state.db });
    expect(state.findMany).toHaveBeenCalledWith({ where: { updatedAt: { lt: cutoff } }, orderBy: [{ updatedAt: "asc" }, { id: "asc" }], take: 500, select: { id: true, version: true, updatedAt: true } });
    expect(state.deleteMany).toHaveBeenCalledWith({ where: { updatedAt: { lt: cutoff }, OR: [{ id: "a".repeat(32), version: 7 }] } });
  });
  it("扫描后并发更新时间或版本推进不会被误删", async () => {
    const state = fixture();
    const snapshot = { id: "a".repeat(32), version: 7, updatedAt: new Date("2026-09-01Z") };
    state.findMany.mockResolvedValue([snapshot]);
    for (const current of [{ ...snapshot, version: 8 }, { ...snapshot, updatedAt: cutoff }, { ...snapshot, updatedAt: now }]) {
      state.deleteMany.mockImplementation(async ({ where }: { where: { updatedAt: { lt: Date }; OR: Array<{ id: string; version: number }> } }) => ({ count: current.updatedAt < where.updatedAt.lt && where.OR.some((row) => row.id === current.id && row.version === current.version) ? 1 : 0 }));
      expect(await cleanupWorkerClaimScanCursors({ now, db: state.db })).toEqual({ count: 0 });
    }
  });
  it.each(["find", "delete"])("%s数据库失败保持原异常", async (phase) => {
    const state = fixture();
    state.findMany.mockResolvedValue([{ id: "a".repeat(32), version: 1, updatedAt: new Date("2026-09-01Z") }]);
    const error = Object.assign(new Error("database unavailable"), { code: "P2034" });
    (phase === "find" ? state.findMany : state.deleteMany).mockRejectedValueOnce(error);
    await expect(cleanupWorkerClaimScanCursors({ now, db: state.db })).rejects.toBe(error);
  });
});
