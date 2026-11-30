import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { QueryExecutor } from "../connectors/database";
import { createDatabaseConnector } from "../connectors/database";
import { createMySqlReadOnlyExecutor, parseMySqlUrl } from "../executors/database";

/**
 * 真实数据库冒烟：用 .env.dev.local 里的测试库账号验证只读执行器。
 *
 * 这里验证的是**执行器的真实行为**，不是 mock：
 * - 只读会话真的能跑 SELECT
 * - 只读会话真的拒绝写（不是靠正则拦的）
 * - 适配器的只读闸门在真实连接前就拒绝写语句
 *
 * 测试库不可达时整文件跳过，并在报告中标记「未验证」，不伪装成功。
 * 该文件不打印任何连接参数——只断言行为。
 */
async function loadTarget(): Promise<ReturnType<typeof parseMySqlUrl> | null> {
  try {
    const raw = await readFile(join(process.cwd(), "../../.env.dev.local"), "utf8");
    const env: Record<string, string> = {};
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const index = trimmed.indexOf("=");
      if (index < 0) continue;
      env[trimmed.slice(0, index)] = trimmed.slice(index + 1).replace(/^["']|["']$/gu, "");
    }
    const host = env.HUMANTHREAD_TEST_DATABASE_HOST;
    const port = env.HUMANTHREAD_TEST_DATABASE_PORT;
    const user = env.HUMANTHREAD_TEST_DATABASE_USERNAME;
    const password = env.HUMANTHREAD_TEST_DATABASE_PASSWORD;
    const database = env.HUMANTHREAD_TEST_DATABASE_NAME;
    if (!host || !user || !password || !database) return null;
    const built = new URL(`mysql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port ?? "3306"}/${database}`);
    return parseMySqlUrl(built.toString());
  } catch {
    return null;
  }
}

async function reachable(target: { host: string; port: number } | null): Promise<boolean> {
  if (!target) return false;
  const { connect } = await import("node:net");
  return new Promise<boolean>((resolve) => {
    const socket = connect({ host: target.host, port: target.port }, () => {
      socket.destroy();
      resolve(true);
    });
    socket.setTimeout(5_000, () => {
      socket.destroy();
      resolve(false);
    });
    socket.on("error", () => resolve(false));
  });
}

const target = await loadTarget();
const online = await reachable(target);

describe.skipIf(!online)("MySQL 只读执行器真实冒烟", () => {
  const connectionString = target
    ? `mysql://${encodeURIComponent(target.user)}:${encodeURIComponent(target.password)}@${target.host}:${target.port}/${target.database}`
    : "";

  it("真实连接执行 SELECT 并返回列名与行", async () => {
    const executor = createMySqlReadOnlyExecutor({ connectionString });
    const result = await executor({ dialect: "mysql", sql: "select 1 as ok, 'humanthread' as who", parameters: [] });
    expect(result.columns).toEqual(["ok", "who"]);
    expect(result.rows[0]).toEqual([1, "humanthread"]);
  }, 30_000);

  it("只读会话真的拒绝写语句（不依赖正则）", async () => {
    // 直接调用执行器绕过适配器闸门，验证数据库侧确实只读。
    const executor = createMySqlReadOnlyExecutor({ connectionString });
    await expect(executor({
      dialect: "mysql",
      sql: "create temporary table ht_probe_should_fail (id int)",
      parameters: [],
    })).rejects.toBeTruthy();
  }, 30_000);

  it("适配器把写语句拦在连接之前", async () => {
    let called = false;
    const spy: QueryExecutor = async () => {
      called = true;
      return { columns: [], rows: [], rowCount: 0 };
    };
    const connector = createDatabaseConnector({ executor: spy });
    await expect(connector.handle(
      "io.humanthread.database.query.select@1",
      { sql: "update tasks set title = 'x'" },
      { credential: "", timeoutMs: 1_000, fetchImpl: fetch, now: Date.now },
    )).rejects.toMatchObject({ code: "connector_input_invalid" });
    expect(called).toBe(false);
  });
});

describe("MySQL 测试库可达性记录", () => {
  it("记录测试库当前是否可达", () => {
    expect(online, "测试库不可达，数据查询真机验证标记为未验证").toBe(true);
  });
});
