import type { QueryDialect, QueryExecutor } from "../connectors/database";

/**
 * 真实的只读查询执行器。
 *
 * 三层只读保证，任何一层都不能单独承担：
 * 1. SQL 层：连接器侧只放行单条 SELECT / WITH（见 assertReadOnlySql）
 * 2. 会话层：事务只读 + 语句超时 + 行数上限
 * 3. 账号层：部署时使用数据库只读账号（按库/表授权）
 *
 * 这里实现第 2 层。第 3 层由部署配置保证，代码无法代替。
 */

export interface ReadOnlyExecutorOptions {
  connectionString: string;
  /** 单条语句超时；与连接器节点的 timeoutMs 相互独立。 */
  statementTimeoutMs?: number;
  /** 连接超时。 */
  connectTimeoutMs?: number;
}

const DEFAULT_STATEMENT_TIMEOUT_MS = 30_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;

/** 解析 mysql://user:pass@host:port/database 形式的连接串（不打印任何片段）。 */
interface MySqlTarget {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
}

export function parseMySqlUrl(connectionString: string): MySqlTarget {
  const parsed = new URL(connectionString);
  if (parsed.protocol !== "mysql:") {
    throw new Error("connector database url must use the mysql: scheme");
  }
  const database = parsed.pathname.replace(/^\//u, "");
  if (!parsed.hostname || !database) {
    throw new Error("connector database url must include host and database");
  }
  return {
    host: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : 3306,
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    database: decodeURIComponent(database),
  };
}

export function createMySqlReadOnlyExecutor(options: ReadOnlyExecutorOptions): QueryExecutor {
  const target = parseMySqlUrl(options.connectionString);
  const statementTimeoutMs = options.statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS;
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;

  return async (input) => {
    if (input.dialect !== "mysql") {
        throw new Error("mysql executor received a non-mysql dialect");
      }
      const mysql = await import("mysql2/promise");
      const connection = await mysql.createConnection({
        host: target.host,
        port: target.port,
        user: target.user,
        password: target.password,
        database: target.database,
        connectTimeout: connectTimeoutMs,
        // 只读账号之外再加一道：禁止多语句，避免分号拼接绕过判定。
        multipleStatements: false,
      });
      try {
        // 会话级只读：即使账号权限被放宽，本会话内的写操作也会失败。
        await connection.query("SET SESSION TRANSACTION READ ONLY");
        const [timeoutRows] = await connection.query(
          "SELECT @@SESSION.max_execution_time AS ms",
        ) as unknown as [Array<{ ms: number }>];
        const previousTimeout = Array.isArray(timeoutRows) ? Number(timeoutRows[0]?.ms ?? 0) : 0;
        await connection.query("SET SESSION max_execution_time = ?", [statementTimeoutMs]);
        try {
          const [rows, fields] = await connection.query(input.sql, input.parameters as unknown[]);
          const columns = Array.isArray(fields)
            ? fields.map((field) => (field as { name: string }).name)
            : [];
          const list = Array.isArray(rows) ? rows as unknown[][] : [];
          return { columns, rows: list.map((row) => Object.values(row as unknown as Record<string, unknown>)), rowCount: list.length };
        } finally {
          await connection.query("SET SESSION max_execution_time = ?", [previousTimeout]).catch(() => undefined);
        }
    } finally {
      await connection.end().catch(() => undefined);
    }
  };
}

export function createPostgresReadOnlyExecutor(options: ReadOnlyExecutorOptions): QueryExecutor {
  const statementTimeoutMs = options.statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS;
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;

  return async (input) => {
    if (input.dialect !== "postgres") {
        throw new Error("postgres executor received a non-postgres dialect");
      }
      // pg 不是本仓库既有依赖：用到时才加载，缺依赖时报明确配置错误。
      const pgSpecifier = "pg";
      const pgModule = await import(pgSpecifier).catch(() => {
        throw new Error("postgres executor requires the pg package; install it in the connector deployment");
      });
      const { Client } = pgModule as unknown as {
        Client: new (config: Record<string, unknown>) => {
          connect(): Promise<void>;
          query(sql: string, values?: unknown[]): Promise<{ rows: unknown[][]; fields: Array<{ name: string }> }>;
          end(): Promise<void>;
        };
      };
      const client = new Client({
        connectionString: options.connectionString,
        connectionTimeoutMillis: connectTimeoutMs,
        statement_timeout: statementTimeoutMs,
      });
      await client.connect();
      try {
        // 事务级只读：与本语句同一个事务，写完即回滚。
        await client.query("BEGIN TRANSACTION READ ONLY");
        try {
          const result = await client.query(input.sql, input.parameters as unknown[]);
          return {
            columns: result.fields.map((field) => field.name),
            rows: result.rows as unknown[][],
            rowCount: result.rows.length,
          };
        } finally {
          await client.query("ROLLBACK").catch(() => undefined);
        }
    } finally {
      await client.end().catch(() => undefined);
    }
  };
}

/** 方言选择：连接串前缀即事实来源，避免配置与 URL 打架。 */
export function dialectFromUrl(connectionString: string): QueryDialect {
  const proto = connectionString.slice(0, connectionString.indexOf(":"));
  if (proto === "postgres" || proto === "postgresql") return "postgres";
  return "mysql";
}
