import { z } from "zod";

import {
  ConnectorError,
  findNode,
  type Connector,
  type ConnectorNodeDefinition,
} from "../contract";

/**
 * 数据查询适配器：只读查询 + 报表导出。
 *
 * 这是四条场景里权限面最大的一条，因此约束也最硬：
 * - 连接串、账号、库名全部由部署策略持有；插件只能给 SQL 与参数
 * - SQL 必须是单条只读语句（SELECT / WITH ... SELECT），写语句在触达执行器前拒绝
 * - 结果按行数上限截断并显式标记，不静默丢数据
 *
 * 注意：正则只做第一道闸门，真正的只读保证来自数据库侧的只读账号
 * （见部署文档：只读账号 + 默认事务只读 + 语句超时）。
 */

const QUERY_SELECT = "io.humanthread.database.query.select@1";
const REPORT_EXPORT = "io.humanthread.database.report.export@1";

export const DATABASE_NODES: ReadonlyArray<ConnectorNodeDefinition> = [
  { nodeType: QUERY_SELECT, upstreamHosts: [], timeoutMs: 45_000 },
  { nodeType: REPORT_EXPORT, upstreamHosts: [], timeoutMs: 60_000 },
];

/** 单次查询默认行数上限；超过即截断并标记。 */
const DEFAULT_MAX_ROWS = 1_000;
const MAX_ROWS = 50_000;

export type ReadOnlyCheck =
  | { ok: true }
  | { ok: false; reason: "statement_not_select" | "multiple_statements" | "write_keyword_detected" };

const WRITE_KEYWORDS = [
  "insert", "update", "delete", "drop", "alter", "create", "truncate",
  "grant", "revoke", "replace", "merge", "call", "exec", "execute",
  "into", "load_file", "outfile", "dumpfile", "pg_read_file", "pg_sleep",
] as const;

/**
 * 只读语句判定。
 *
 * 顺序很重要：先剥注释再判多语句，最后才判写关键字与首词，
 * 这样 `SELECT 1; DROP TABLE x` 会稳定落在 multiple_statements，
 * 而不是被首词 SELECT 放行。
 */
export function assertReadOnlySql(rawSql: string): ReadOnlyCheck {
  const withoutComments = rawSql
    .replace(/\/\*[\s\S]*?\*\//gu, " ")
    .replace(/--[^\n]*/gu, " ")
    .replace(/#[^\n]*/gu, " ");
  const trimmed = withoutComments.trim();
  // 去掉末尾分号后不应再出现分号：出现即多语句。
  const withoutTrailing = trimmed.replace(/;+\s*$/u, "");
  if (withoutTrailing.includes(";")) return { ok: false, reason: "multiple_statements" };
  if (!withoutTrailing) return { ok: false, reason: "statement_not_select" };
  const normalized = withoutTrailing.toLowerCase().replace(/\s+/gu, " ");
  const firstWord = /^[a-z]+/u.exec(normalized)?.[0] ?? "";
  if (firstWord !== "select" && firstWord !== "with") {
    return { ok: false, reason: "statement_not_select" };
  }
  // 逐词匹配，避免 `selected_at` 这种列名被误判成 select into。
  const words = normalized.match(/[a-z_]+/gu) ?? [];
  if (containsWriteKeyword(words)) return { ok: false, reason: "write_keyword_detected" };
  return { ok: true };
}

function containsWriteKeyword(words: readonly string[]): boolean {
  // `into` 只在 SELECT ... INTO 时才是写；这里一律拒绝，代价可信度更高。
  return words.some((word) => (WRITE_KEYWORDS as readonly string[]).includes(word));
}

const querySelectInput = z.object({
  sql: z.string().trim().min(1).max(20_000),
  parameters: z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).max(200).optional(),
  maxRows: z.number().int().min(1).max(MAX_ROWS).optional(),
}).strict();

const reportExportInput = z.object({
  sql: z.string().trim().min(1).max(20_000),
  parameters: z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).max(200).optional(),
  sheetName: z.string().trim().min(1).max(31),
  title: z.string().trim().min(1).max(200).optional(),
  maxRows: z.number().int().min(1).max(MAX_ROWS).optional(),
}).strict();

function parseInput<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new ConnectorError("connector_input_invalid", parsed.error.issues[0]?.message ?? "invalid input");
  }
  return parsed.data;
}

function requireReadOnly(sql: string, check = assertReadOnlySql(sql)): void {
  if (!check.ok) {
    throw new ConnectorError("connector_input_invalid", `sql is not a single read-only statement (${check.reason})`);
  }
}

export type QueryDialect = "mysql" | "postgres";

/** 执行器就是一个函数：部署侧注入真实实现，测试侧注入 stub。 */
export type QueryExecutor = (input: {
  dialect: QueryDialect;
  sql: string;
  parameters: ReadonlyArray<string | number | boolean | null>;
}) => Promise<{ columns: string[]; rows: unknown[][]; rowCount?: number }>;

export interface DatabaseConnector extends Connector {
  readonly id: "database";
}

export function createDatabaseConnector(options: {
  executor: QueryExecutor;
  dialect?: QueryDialect;
  maxRows?: number;
}): DatabaseConnector {
  const dialect = options.dialect ?? "mysql";
  const maxRows = options.maxRows ?? DEFAULT_MAX_ROWS;

  const runQuery = async (input: z.infer<typeof querySelectInput>) => {
    requireReadOnly(input.sql);
    const limit = Math.min(input.maxRows ?? maxRows, maxRows);
    const result = await options.executor({
      dialect,
      sql: input.sql,
      parameters: input.parameters ?? [],
    });
    const total = result.rowCount ?? result.rows.length;
    return {
      columns: result.columns,
      rows: result.rows.slice(0, limit),
      rowCount: total,
      truncated: total > limit,
    };
  };

  const runExport = async (input: z.infer<typeof reportExportInput>) => {
    requireReadOnly(input.sql);
    const limit = Math.min(input.maxRows ?? maxRows, maxRows);
    const result = await options.executor({
      dialect,
      sql: input.sql,
      parameters: input.parameters ?? [],
    });
    const rows = result.rows.slice(0, limit);
    const { default: ExcelJS } = await import("exceljs");
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet(input.sheetName);
    if (input.title) {
      sheet.addRow([input.title]);
      sheet.addRow([]);
    }
    sheet.addRow(result.columns);
    for (const row of rows) {
      // 行列按查询返回的列顺序落表；未声明列不会出现。
      sheet.addRow(row.map((cell) => normalizeCell(cell)));
    }
    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
    return {
      contentBase64: buffer.toString("base64"),
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      sheetName: input.sheetName,
      rowCount: rows.length,
      truncated: (result.rowCount ?? result.rows.length) > limit,
      // 导出物带上实际执行的 SQL，便于审计对账。
      sql: input.sql,
      byteLength: buffer.byteLength,
    };
  };

  return {
    id: "database",
    nodes: DATABASE_NODES,
    async handle(nodeType, input) {
      findNode(this, nodeType);
      switch (nodeType) {
        case QUERY_SELECT:
          return runQuery(parseInput(querySelectInput, input));
        case REPORT_EXPORT:
          return runExport(parseInput(reportExportInput, input));
        default:
          throw new ConnectorError("connector_node_unknown", "this connector does not provide the requested node type");
      }
    },
  };
}

/** 只保留可安全写入表格的标量：对象/二进制一律转字符串，避免把结构体塞进单元格。 */
function normalizeCell(value: unknown): string | number | boolean | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return `<binary ${value.byteLength} bytes>`;
  return JSON.stringify(value);
}
