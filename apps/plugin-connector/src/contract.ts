import { z } from "zod";

/**
 * 业务场景插件的适配服务契约。
 *
 * 背景：插件市场此前只有 Worker 运行所需的基础依赖库，没有任何行业场景能力。
 * 场景插件统一走 `remote_connector` 形态——平台不执行第三方代码，只按公司策略
 * 下发的端点发起 HTTPS 调用。本服务就是该端点的实现方：把插件的节点调用翻译成
 * 对应 SaaS（GitLab / 飞书 / 文档处理 / 数据库）的真实请求。
 *
 * 安全边界（与 plugin-remote-connector 执行器一致）：
 * - 一次调用只携带一个已授权凭据，凭据只从请求头读取，绝不进入请求体或日志
 * - 拒绝未声明的 nodeType：适配服务不是通用代理
 * - 错误信息脱敏：不回传对端响应体、地址或凭据
 */

/** 插件节点调用的统一入口载荷，由 remote_connector 执行器构造。 */
export const connectorRequestSchema = z.object({
  nodeType: z.string().trim().min(3).max(191),
  input: z.unknown(),
}).strict();

export type ConnectorRequest = z.infer<typeof connectorRequestSchema>;

export type ConnectorErrorCode =
  | "connector_node_unknown"
  | "connector_input_invalid"
  | "connector_credential_missing"
  | "connector_credential_forbidden"
  | "connector_upstream_denied"
  | "connector_upstream_unavailable"
  | "connector_upstream_error"
  | "connector_response_invalid"
  | "connector_timeout";

export class ConnectorError extends Error {
  readonly code: ConnectorErrorCode;
  /** 上游 HTTP 状态码；只在脱敏后用于诊断，不携带响应体。 */
  readonly upstreamStatus?: number;

  constructor(code: ConnectorErrorCode, message: string, upstreamStatus?: number) {
    super(`${code}: ${message}`);
    this.name = "ConnectorError";
    this.code = code;
    if (upstreamStatus !== undefined) this.upstreamStatus = upstreamStatus;
  }
}

/** 单次上游调用的硬上限；插件声明的超时不能越过它。 */
export const CONNECTOR_MAX_TIMEOUT_MS = 60_000;

export function connectorTimeoutMs(declared: number | undefined): number {
  if (declared === undefined || !Number.isFinite(declared) || declared <= 0) return CONNECTOR_MAX_TIMEOUT_MS;
  return Math.min(Math.floor(declared), CONNECTOR_MAX_TIMEOUT_MS);
}

/** 某类凭据可以访问的上游主机；未列入的 host 一律拒绝。 */
export interface ConnectorHostAllowlist {
  readonly hosts: ReadonlyArray<string>;
}

/**
 * 校验上游地址：必须是 https，且主机落在该连接器声明的白名单内。
 *
 * 与执行器侧的「拒绝内网地址」是并列的两道闸门：执行器拦 SSRF，
 * 这里拦「凭据被送到非预期厂商域名」。
 */
export function assertUpstreamAllowed(url: string, allowlist: ConnectorHostAllowlist): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ConnectorError("connector_upstream_denied", "upstream url is not a valid URL");
  }
  if (parsed.protocol !== "https:") {
    throw new ConnectorError("connector_upstream_denied", "upstream url must use https");
  }
  const host = parsed.hostname.toLowerCase();
  const allowed = allowlist.hosts.some((candidate) => host === candidate || host.endsWith(`.${candidate}`));
  if (!allowed) {
    throw new ConnectorError("connector_upstream_denied", "upstream host is not in the connector allowlist");
  }
  return parsed;
}

/**
 * 从请求头里取凭据。
 *
 * 只接受单一方案前缀（例如 Bearer），且不接受空值：宁可失败关闭，
 * 也不能用空凭据去调用上游（某些 SaaS 会把匿名请求当成误配置继续处理）。
 */
export function readCredentialHeader(
  headers: Record<string, string | undefined>,
  options: { header: string; scheme?: string },
): string {
  const raw = headers[options.header.toLowerCase()] ?? headers[options.header];
  if (typeof raw !== "string" || !raw.trim()) {
    throw new ConnectorError("connector_credential_missing", "connector call is missing its credential header");
  }
  const value = raw.trim();
  if (options.scheme) {
    const prefix = `${options.scheme} `;
    // 先判「有方案但没令牌」：`Bearer   ` 是空凭据，不是方案错误，
    // 否则会把配置缺失误报成安全问题，排查方向被带偏。
    if (value === options.scheme) {
      throw new ConnectorError("connector_credential_missing", "credential header carries an empty token");
    }
    if (!value.startsWith(prefix)) {
      throw new ConnectorError("connector_credential_forbidden", "credential header does not use the expected scheme");
    }
    const token = value.slice(prefix.length).trim();
    if (!token) throw new ConnectorError("connector_credential_missing", "credential header carries an empty token");
    return token;
  }
  return value;
}

/** 只回报状态码与错误码，绝不回报上游响应体。 */
export function upstreamFailure(status: number): ConnectorError {
  if (status === 401 || status === 403) {
    return new ConnectorError("connector_credential_forbidden", `upstream rejected the credential (HTTP ${status})`, status);
  }
  if (status === 429) {
    return new ConnectorError("connector_upstream_unavailable", "upstream rate limit reached (HTTP 429)", status);
  }
  if (status >= 500) {
    return new ConnectorError("connector_upstream_unavailable", `upstream is unavailable (HTTP ${status})`, status);
  }
  return new ConnectorError("connector_upstream_error", `upstream rejected the request (HTTP ${status})`, status);
}

/** 一次连接的执行上下文：凭据 + 超时 + 可注入的 fetch（便于测试）。 */
export interface ConnectorContext {
  credential: string;
  timeoutMs: number;
  fetchImpl: typeof fetch;
  now(): number;
}

export function createContext(input: {
  credential: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}): ConnectorContext {
  return {
    credential: input.credential,
    timeoutMs: connectorTimeoutMs(input.timeoutMs),
    fetchImpl: input.fetchImpl ?? fetch,
    now: input.now ?? Date.now,
  };
}

/** 连接器可以对外声明的节点定义。 */
export interface ConnectorNodeDefinition {
  readonly nodeType: string;
  /** 该节点需要访问的上游主机白名单。 */
  readonly upstreamHosts: ReadonlyArray<string>;
  readonly timeoutMs: number;
}

export interface Connector {
  readonly id: "gitlab" | "feishu" | "document" | "database";
  readonly nodes: ReadonlyArray<ConnectorNodeDefinition>;
  handle(nodeType: string, input: unknown, context: ConnectorContext): Promise<unknown>;
}

export function findNode(connector: Connector, nodeType: string): ConnectorNodeDefinition {
  const node = connector.nodes.find((candidate) => candidate.nodeType === nodeType);
  if (!node) throw new ConnectorError("connector_node_unknown", "this connector does not provide the requested node type");
  return node;
}
