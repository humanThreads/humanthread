import { createServer } from "node:http";

import { ConnectorError } from "./contract";
import { connectorServiceRequestSchema } from "./service";
import { callConnector, connectorErrorResponse, createRegistry, type ConnectorRegistry } from "./service";
import { createMySqlReadOnlyExecutor, createPostgresReadOnlyExecutor } from "./executors/database";
import type { QueryExecutor } from "./connectors/database";

/**
 * 适配服务的最小 HTTP 外壳。
 *
 * 只做收发与错误映射，全部业务逻辑在连接器里，便于单测覆盖。
 *
 * 环境变量（只记变量名，值来自部署密钥）：
 * - HUMANTHREAD_CONNECTOR_BIND / HUMANTHREAD_CONNECTOR_PORT
 * - HUMANTHREAD_CONNECTOR_SHARED_SECRET：与平台侧端点策略共享的调用密钥
 * - HUMANTHREAD_CONNECTOR_DB_URL：只读数据库连接串（mysql:// 或 postgres://）
 * - HUMANTHREAD_CONNECTOR_DB_DIALECT：mysql | postgres
 */

export interface ConnectorServerOptions {
  registry: ConnectorRegistry;
  /** 共享密钥：请求头 x-connector-secret 必须匹配；未配置时拒绝启动。 */
  sharedSecret: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const MAX_BODY_BYTES = 64 * 1024 * 1024;

export function createConnectorServer(options: ConnectorServerOptions) {
  if (!options.sharedSecret.trim()) {
    throw new Error("connector server requires a shared secret");
  }

  return createServer(async (request, response) => {
    const respond = (status: number, body: unknown) => {
      const payload = JSON.stringify(body);
      response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(payload);
    };

    if (request.method !== "POST" || request.url !== "/invoke") {
      respond(404, { code: "connector_node_unknown", message: "only POST /invoke is served" });
      return;
    }
    if (request.headers["x-connector-secret"] !== options.sharedSecret) {
      respond(401, { code: "connector_credential_missing", message: "connector call is missing its shared secret" });
      return;
    }

    let raw = "";
    try {
      raw = await readBody(request);
    } catch (error) {
      respond(413, { code: "connector_input_invalid", message: error instanceof Error ? error.message : "payload too large" });
      return;
    }

    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(raw);
    } catch {
      respond(400, { code: "connector_input_invalid", message: "request body is not valid JSON" });
      return;
    }
    const parsed = connectorServiceRequestSchema.safeParse(parsedBody);
    if (!parsed.success) {
      respond(400, {
        code: "connector_input_invalid",
        message: parsed.error.issues[0]?.message ?? "request body is invalid",
      });
      return;
    }

    try {
      const result = await callConnector({
        registry: options.registry,
        nodeType: parsed.data.nodeType,
        payload: parsed.data.input,
        headers: Object.fromEntries(
          Object.entries(request.headers).map(([key, value]) => [key, Array.isArray(value) ? value[0] : value]),
        ),
        ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
        ...(options.now === undefined ? {} : { now: options.now }),
      });
      respond(200, result);
    } catch (error) {
      const mapped = connectorErrorResponse(error);
      // 只有可分类错误才回报细节；未知异常只在服务端日志出现。
      if (error instanceof ConnectorError) {
        respond(mapped.status, mapped.body);
        return;
      }
      process.stderr.write(`connector_internal_error: ${error instanceof Error ? error.message : String(error)}\n`);
      respond(mapped.status, mapped.body);
    }
  });
}

async function readBody(request: AsyncIterable<Buffer>): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.byteLength;
    if (total > MAX_BODY_BYTES) throw new Error("request body exceeds the connector limit");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** 从环境变量装配：数据库连接串缺省时不注册 database 连接器。 */
export function deploymentFromEnv(env: NodeJS.ProcessEnv): {
  registry: ConnectorRegistry;
  databaseExecutor?: QueryExecutor;
} {
  const databaseUrl = env.HUMANTHREAD_CONNECTOR_DB_URL?.trim();
  const dialect = env.HUMANTHREAD_CONNECTOR_DB_DIALECT === "postgres" ? "postgres" : "mysql";
  if (!databaseUrl) return { registry: createRegistry({}) };
  const executor = dialect === "postgres"
    ? createPostgresReadOnlyExecutor({ connectionString: databaseUrl })
    : createMySqlReadOnlyExecutor({ connectionString: databaseUrl });
  return { registry: createRegistry({ database: { executor, dialect } }), databaseExecutor: executor };
}
