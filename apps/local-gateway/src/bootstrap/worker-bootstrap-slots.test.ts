import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openGatewayDatabase, type GatewayDatabase } from "../persistence/sqlite";
import { createWorkerBootstrapSlots } from "./worker-bootstrap-slots";

/**
 * 引导令牌：每槽位一条长期令牌，写在网关自己的 SQLite，用于换短期 Worker 会话。
 *
 * 背景：此前 `bootstrapSlots.revoke` 没有任何调用方，槽位销毁只删了 K8s Secret，
 * 数据库里的长期令牌仍然有效——销毁槽位后旧令牌还能换到新会话。
 * 这里把注册表抽成独立模块，用真实 SQLite 用例锁定“销毁即失效”。
 */

const roots: string[] = [];
const databases: GatewayDatabase[] = [];

afterEach(async () => {
  for (const database of databases.splice(0)) database.close();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "humanthread-bootstrap-slots-"));
  roots.push(root);
  const database = await openGatewayDatabase({ path: join(root, "gateway.db"), mode: "single", dataDir: root });
  databases.push(database);
  return { database, slots: createWorkerBootstrapSlots(database) };
}

describe("worker bootstrap slot tokens", () => {
  it("issues one stable token per slot and reuses it", async () => {
    const { slots } = await fixture();
    const first = slots.ensure("slot-resident-1");
    expect(first).toMatch(/^htboot_[A-Za-z0-9_-]{20,}$/u);
    expect(slots.ensure("slot-resident-1")).toBe(first);
  });

  it("resolves an active token back to its slot", async () => {
    const { slots } = await fixture();
    const token = slots.ensure("slot-resident-1");
    expect(slots.resolve(token)).toBe("slot-resident-1");
    expect(slots.resolve("htboot_unknown")).toBeNull();
    expect(slots.resolve("not-a-bootstrap-token")).toBeNull();
  });

  it("stops resolving a token once its slot is revoked", async () => {
    const { database, slots } = await fixture();
    const token = slots.ensure("slot-resident-1");
    slots.revoke("slot-resident-1");
    expect(slots.resolve(token)).toBeNull();
    const row = database.queryOne(
      "SELECT revoked_at FROM gateway_worker_bootstrap_tokens WHERE slot_id = ?",
      "slot-resident-1",
    );
    expect(row?.revoked_at).not.toBeNull();
    // 再次 ensure 会签发新令牌，旧令牌继续失效。
    const rotated = slots.ensure("slot-resident-1");
    expect(rotated).not.toBe(token);
    expect(slots.resolve(token)).toBeNull();
    expect(slots.resolve(rotated)).toBe("slot-resident-1");
  });

  it("keeps other slots usable when one is revoked", async () => {
    const { slots } = await fixture();
    const a = slots.ensure("slot-resident-1");
    const b = slots.ensure("slot-resident-2");
    slots.revoke("slot-resident-1");
    expect(slots.resolve(a)).toBeNull();
    expect(slots.resolve(b)).toBe("slot-resident-2");
  });
});
