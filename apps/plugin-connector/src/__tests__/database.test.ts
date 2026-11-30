import { describe, expect, it, vi } from "vitest";

import { createContext } from "../contract";
import {
  DATABASE_NODES,
  assertReadOnlySql,
  createDatabaseConnector,
  type QueryExecutor,
} from "../connectors/database";

const context = () => createContext({ credential: "unused", fetchImpl: fetch, timeoutMs: 10_000 });

function executorStub(result: { columns: string[]; rows: unknown[][] } = { columns: ["id"], rows: [[1]] }) {
  const queries: Array<{ dialect: string; sql: string; parameters: unknown[] }> = [];
  const execute: QueryExecutor = vi.fn(async (input) => {
    queries.push({ dialect: input.dialect, sql: input.sql, parameters: input.parameters });
    return { columns: result.columns, rows: result.rows, rowCount: result.rows.length };
  }) as unknown as QueryExecutor;
  return { execute, queries };
}

describe("数据查询适配器", () => {
  it("声明只读查询与报表导出两个节点", () => {
    expect(DATABASE_NODES.map((node) => node.nodeType)).toEqual([
      "io.humanthread.database.query.select@1",
      "io.humanthread.database.report.export@1",
    ]);
    expect(DATABASE_NODES.every((node) => node.upstreamHosts.length === 0)).toBe(true);
  });

  it("只读校验：SELECT / WITH 放行，其余（含多语句）一律拒绝", () => {
    expect(assertReadOnlySql("SELECT id FROM tasks")).toEqual({ ok: true });
    expect(assertReadOnlySql("  with x as (select 1) select * from x  ").ok).toBe(true);
    expect(assertReadOnlySql("select id from tasks -- 注释\n").ok).toBe(true);
    expect(assertReadOnlySql("INSERT INTO tasks VALUES (1)")).toMatchObject({ ok: false, reason: "statement_not_select" });
    expect(assertReadOnlySql("SELECT 1; DROP TABLE tasks")).toMatchObject({ ok: false, reason: "multiple_statements" });
    expect(assertReadOnlySql("SELECT * INTO copy FROM tasks")).toMatchObject({ ok: false, reason: "write_keyword_detected" });
    expect(assertReadOnlySql("/*x*/ DELETE FROM tasks")).toMatchObject({ ok: false, reason: "statement_not_select" });
  });

  it("查询：方言与凭据由部署策略决定，插件只能给 SQL 与参数", async () => {
    const { execute, queries } = executorStub({ columns: ["short_id", "title"], rows: [["HT100206", "阶段3"]] });
    const connector = createDatabaseConnector({ executor: execute });
    const result = await connector.handle(
      "io.humanthread.database.query.select@1",
      { sql: "select short_id, title from tasks where project_id = ?", parameters: ["p1"] },
      context(),
    );
    expect(queries).toEqual([{ dialect: "mysql", sql: "select short_id, title from tasks where project_id = ?", parameters: ["p1"] }]);
    expect(result).toEqual({ columns: ["short_id", "title"], rows: [["HT100206", "阶段3"]], rowCount: 1, truncated: false });
  });

  it("查询：超过行数上限时截断并标记，不静默丢数据", async () => {
    const { execute } = executorStub({ columns: ["id"], rows: [[1], [2], [3]] });
    const connector = createDatabaseConnector({ executor: execute, maxRows: 2 });
    const result = await connector.handle(
      "io.humanthread.database.query.select@1",
      { sql: "select id from tasks" },
      context(),
    ) as { rows: unknown[][]; truncated: boolean; rowCount: number };
    expect(result.rows).toHaveLength(2);
    expect(result.truncated).toBe(true);
    expect(result.rowCount).toBe(3);
  });

  it("查询：写语句在到达执行器之前就被拒绝", async () => {
    const { execute, queries } = executorStub();
    const connector = createDatabaseConnector({ executor: execute });
    await expect(connector.handle(
      "io.humanthread.database.query.select@1",
      { sql: "delete from tasks" },
      context(),
    )).rejects.toMatchObject({ code: "connector_input_invalid" });
    expect(queries).toHaveLength(0);
  });

  it("查询：单次请求不能声明连接串或凭据（避免插件自带数据源）", async () => {
    const { execute } = executorStub();
    const connector = createDatabaseConnector({ executor: execute });
    await expect(connector.handle(
      "io.humanthread.database.query.select@1",
      { sql: "select 1", connectionString: "mysql://root@192.0.2.10" },
      context(),
    )).rejects.toMatchObject({ code: "connector_input_invalid" });
  });

  it("报表导出：复用只读校验并产出 xlsx，行数与查询结果一致", async () => {
    const { execute } = executorStub({
      columns: ["pipeline", "status"],
      rows: [["#991", "success"], ["#992", "failed"]],
    });
    const connector = createDatabaseConnector({ executor: execute });
    const result = await connector.handle(
      "io.humanthread.database.report.export@1",
      {
        sql: "select pipeline, status from ci_results",
        sheetName: "CI",
        title: "流水线结果",
      },
      context(),
    ) as { contentBase64: string; rowCount: number; sheetName: string; sql: string; byteLength: number };
    expect(result.rowCount).toBe(2);
    expect(result.sheetName).toBe("CI");
    // 导出物里带着实际执行的 SQL，便于审计对账。
    expect(result.sql).toBe("select pipeline, status from ci_results");
    const buffer = Buffer.from(result.contentBase64, "base64");
    expect(buffer.subarray(0, 2).toString("latin1")).toBe("PK");
    expect(buffer.byteLength).toBe(result.byteLength);
  });

  it("报表导出：写语句同样拒绝", async () => {
    const { execute, queries } = executorStub();
    const connector = createDatabaseConnector({ executor: execute });
    await expect(connector.handle(
      "io.humanthread.database.report.export@1",
      { sql: "update tasks set title = 'x'", sheetName: "s" },
      context(),
    )).rejects.toMatchObject({ code: "connector_input_invalid" });
    expect(queries).toHaveLength(0);
  });

  it("普通话种可选：部署策略可切到 PostgreSQL", async () => {
    const { execute, queries } = executorStub();
    const connector = createDatabaseConnector({ executor: execute, dialect: "postgres" });
    await connector.handle(
      "io.humanthread.database.query.select@1",
      { sql: "select 1" },
      context(),
    );
    expect(queries[0]!.dialect).toBe("postgres");
  });

  it("未声明节点与非法输入都拒绝", async () => {
    const { execute } = executorStub();
    const connector = createDatabaseConnector({ executor: execute });
    await expect(connector.handle("io.humanthread.database.query.execute@1", {}, context()))
      .rejects.toMatchObject({ code: "connector_node_unknown" });
    await expect(connector.handle("io.humanthread.database.query.select@1", { sql: "" }, context()))
      .rejects.toMatchObject({ code: "connector_input_invalid" });
  });
});
