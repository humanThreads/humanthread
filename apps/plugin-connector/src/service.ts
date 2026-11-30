import { z } from "zod";

import {
  ConnectorError,
  createContext,
  type Connector,
  type ConnectorContext,
} from "./contract";
import { createDatabaseConnector, type QueryExecutor } from "./connectors/database";
import { createDocumentConnector, type OcrExecutor } from "./connectors/document";
import { createFeishuConnector } from "./connectors/feishu";
import { createGitLabConnector } from "./connectors/gitlab";

/**
 * 适配服务入口：一次 HTTP 调用 → 一个场景连接器 → 一个节点结果。
 *
 * 边界：
 * - 路由只看 nodeType 前缀，未注册的连接器一律不接
 * - 凭据从请求头取，按连接器各自的方案解析（GitLab Bearer / 飞书 appId:appSecret）
 * - 失败只返回稳定错误码与状态码，不返回上游响应体
 */

export const connectorServiceRequestSchema = z.object({
  nodeType: z.string().trim().min(3).max(191),
  input: z.unknown(),
}).strict();

export type ConnectorServiceRequest = z.infer<typeof connectorServiceRequestSchema>;

export interface ConnectorDeployment {
  gitlab?: { baseUrl?: string };
  feishu?: { baseUrl?: string };
  document?: { ocr?: OcrExecutor };
  database?: { executor: QueryExecutor; dialect?: "mysql" | "postgres"; maxRows?: number };
}

export interface ConnectorRegistry {
  readonly connectors: ReadonlyArray<Connector>;
  resolve(nodeType: string): Connector | null;
}

export function createRegistry(deployment: ConnectorDeployment): ConnectorRegistry {
  const connectors: Connector[] = [
    createGitLabConnector(deployment.gitlab ?? {}),
    createFeishuConnector(deployment.feishu ?? {}),
    createDocumentConnector(deployment.document ?? {}),
    ...(deployment.database ? [createDatabaseConnector(deployment.database)] : []),
  ];
  return {
    connectors,
    resolve(nodeType) {
      return connectors.find((connector) => connector.nodes.some((node) => node.nodeType === nodeType)) ?? null;
    },
  };
}

/** 每个连接器的凭据形态不同，注册在连接器 id 上，避免各节点重复判断。 */
const CREDENTIAL_SCHEMES = {
  gitlab: { header: "authorization", scheme: "Bearer" },
  feishu: { header: "authorization", scheme: "Bearer" },
  document: null,
  database: null,
} as const;

export interface ConnectorCallResult {
  nodeType: string;
  connectorId: string;
  output: unknown;
  durationMs: number;
}

export async function callConnector(input: {
  registry: ConnectorRegistry;
  nodeType: string;
  payload: unknown;
  headers: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  now?: () => number;
}): Promise<ConnectorCallResult> {
  const connector = input.registry.resolve(input.nodeType);
  if (!connector) {
    throw new ConnectorError("connector_node_unknown", "no connector provides the requested node type");
  }
  const scheme = CREDENTIAL_SCHEMES[connector.id];
  let credential = "";
  if (scheme) {
    const { readCredentialHeader } = await import("./contract");
    credential = readCredentialHeader(input.headers, scheme);
  }
  const node = connector.nodes.find((candidate) => candidate.nodeType === input.nodeType)!;
  const context: ConnectorContext = createContext({
    credential,
    timeoutMs: node.timeoutMs,
    ...(input.fetchImpl === undefined ? {} : { fetchImpl: input.fetchImpl }),
    ...(input.now === undefined ? {} : { now: input.now }),
  });
  const startedAt = Date.now();
  const output = await connector.handle(input.nodeType, input.payload, context);
  return {
    nodeType: input.nodeType,
    connectorId: connector.id,
    output,
    durationMs: Date.now() - startedAt,
  };
}

/** 失败响应的统一形状：错误码 + 脱敏消息 + 可选上游状态码。 */
export function connectorErrorResponse(error: unknown): {
  status: number;
  body: { code: string; message: string; upstreamStatus?: number };
} {
  if (error instanceof ConnectorError) {
    const status = error.code === "connector_node_unknown"
      ? 404
      : error.code === "connector_input_invalid"
        ? 400
        : error.code === "connector_credential_missing"
          ? 401
          : error.code === "connector_credential_forbidden"
            ? 403
            : error.code === "connector_timeout"
              ? 504
              : 502;
    return {
      status,
      body: {
        code: error.code,
        message: error.message.slice(error.message.indexOf(": ") + 2),
        ...(error.upstreamStatus === undefined ? {} : { upstreamStatus: error.upstreamStatus }),
      },
    };
  }
  // 未预期异常不外泄堆栈：日志侧记，响应侧只给稳定码。
  return { status: 500, body: { code: "connector_internal_error", message: "connector failed unexpectedly" } };
}
