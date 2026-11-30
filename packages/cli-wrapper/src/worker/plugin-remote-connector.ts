/**
 * remote_connector 插件执行器。
 *
 * 这类插件不把代码跑在平台内，只通过 HTTPS 调用外部 SaaS 端点，
 * 是覆盖「各行各业」成本最低的扩展形态。
 *
 * 安全要点：
 * - 只允许 https，网络策略为 none 时直接拒绝
 * - 拒绝回环/内网/链路本地地址，防 SSRF
 * - 凭据只放请求头，绝不进入 URL 或请求体
 * - 超时取声明值与安全上限的较小值
 */

export interface RemoteConnectorSpec {
  packageId: string;
  version: string;
  digest: string;
  nodeType: string;
  baseUrl: string;
  /** 凭据放在哪个请求头，例如 Authorization。 */
  credentialHeader?: string;
  /** 头部方案前缀，例如 Bearer。 */
  credentialScheme?: string;
  timeoutMs: number;
  networkPolicy: "none" | "allowlisted" | "internet";
}

/** 单次调用的硬上限：插件声明再长也不能超过。 */
const MAX_TIMEOUT_MS = 120_000;

export function remoteConnectorTimeoutMs(declared: number): number {
  if (!Number.isFinite(declared) || declared <= 0) return MAX_TIMEOUT_MS;
  return Math.min(declared, MAX_TIMEOUT_MS);
}

/** 内网/回环/链路本地等不应被外部插件访问的地址。 */
function isBlockedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "0.0.0.0" || host === "::1" || host === "::") return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 127 || a === 10) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

/**
 * 强制校验网络权限。
 *
 * 只声明不校验等于没有权限模型：插件不写 network.allowlisted
 * 也能发起外部请求，因此必须在执行前显式拒绝。
 */
export function assertRemoteConnectorPermission(input: {
  permissions: readonly string[];
  network: "none" | "allowlisted" | "internet";
}): { ok: boolean; reason: string } {
  if (input.network === "none") {
    return { ok: false, reason: "remote connector requires network access but resource policy is none" };
  }
  if (!input.permissions.includes("network.allowlisted")) {
    return { ok: false, reason: "plugin node must declare the network.allowlisted permission" };
  }
  return { ok: true, reason: "" };
}

export function validateRemoteConnectorEndpoint(
  baseUrl: string,
  networkPolicy: RemoteConnectorSpec["networkPolicy"],
): { ok: boolean; reason: string } {
  if (networkPolicy === "none") {
    return { ok: false, reason: "network policy is none; remote connector calls are not allowed" };
  }
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return { ok: false, reason: "endpoint is not a valid URL" };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, reason: "endpoint must use https" };
  }
  if (isBlockedHost(parsed.hostname)) {
    return { ok: false, reason: "endpoint points to a private, loopback or link-local address" };
  }
  return { ok: true, reason: "" };
}

export interface RemoteConnectorRequest {
  url: string;
  headers: Record<string, string>;
  body: { nodeType: string; input: unknown };
}

export function buildRemoteConnectorRequest(input: {
  spec: RemoteConnectorSpec;
  input: unknown;
  credential: string | null;
  traceId?: string;
}): RemoteConnectorRequest {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (input.credential) {
    const headerName = input.spec.credentialHeader?.trim() || "Authorization";
    const scheme = input.spec.credentialScheme?.trim();
    headers[headerName] = scheme ? `${scheme} ${input.credential}` : input.credential;
  }
  if (input.traceId) headers["x-humanthread-trace-id"] = input.traceId;
  return {
    url: input.spec.baseUrl.replace(/\/+$/u, ""),
    headers,
    body: { nodeType: input.spec.nodeType, input: input.input ?? null },
  };
}

export type RemoteConnectorResult =
  | { ok: true; output: unknown }
  | { ok: false; code: string; message: string };

export async function runRemoteConnector(input: {
  spec: RemoteConnectorSpec;
  input: unknown;
  credential: string | null;
  traceId?: string;
  fetchImpl: typeof fetch;
}): Promise<RemoteConnectorResult> {
  const endpoint = validateRemoteConnectorEndpoint(input.spec.baseUrl, input.spec.networkPolicy);
  if (!endpoint.ok) return { ok: false, code: "remote_connector_endpoint_rejected", message: endpoint.reason };

  const request = buildRemoteConnectorRequest({
    spec: input.spec,
    input: input.input,
    credential: input.credential,
    ...(input.traceId ? { traceId: input.traceId } : {}),
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), remoteConnectorTimeoutMs(input.spec.timeoutMs));
  try {
    const response = await input.fetchImpl(request.url, {
      method: "POST",
      headers: request.headers,
      body: JSON.stringify(request.body),
      signal: controller.signal,
    });
    if (!response.ok) {
      return {
        ok: false,
        code: "remote_connector_http_error",
        // 只回报状态码，不回报响应体，避免泄漏对端内部信息。
        message: `remote endpoint returned HTTP ${response.status}`,
      };
    }
    const text = await response.text();
    if (!text.trim()) return { ok: true, output: null };
    try {
      return { ok: true, output: JSON.parse(text) };
    } catch {
      return { ok: false, code: "remote_connector_invalid_json", message: "remote endpoint did not return JSON" };
    }
  } catch (error) {
    // 不把原始错误（可能含内部地址）透给调用方。
    const aborted = error instanceof Error && error.name === "AbortError";
    return {
      ok: false,
      code: aborted ? "remote_connector_timeout" : "remote_connector_unreachable",
      message: aborted ? "remote endpoint did not respond in time" : "remote endpoint is unreachable",
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 从网关已签发的执行凭据里取出该插件声明的那一个。
 *
 * 关键安全约束：只取 manifest.credentialScopes 里声明、且确实已授权的项。
 * 绝不能让插件拿到未声明的凭据（例如模型调用密钥），否则等于把平台密钥
 * 发给任意第三方端点。
 */
export function resolveRemoteConnectorCredential(input: {
  scopes: ReadonlyArray<{ name: string; purpose: string }>;
  granted: Record<string, string>;
}): string | null {
  for (const scope of input.scopes) {
    const value = input.granted[scope.name];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

/**
 * 解析 remote_connector 的端点。
 *
 * manifest 不允许声明 baseUrl（插件作者不能指定数据发往哪里，否则可窃取数据），
 * 端点只能来自公司策略下发。策略缺失时执行必须失败，而不是回退到任何默认值。
 */
export function resolveRemoteConnectorEndpoint(input: {
  provisionedBaseUrl: string | undefined;
  networkPolicy: "none" | "allowlisted" | "internet";
}): { ok: true; baseUrl: string } | { ok: false; code: string; message: string } {
  if (!input.provisionedBaseUrl || !input.provisionedBaseUrl.trim()) {
    return {
      ok: false,
      code: "remote_connector_endpoint_not_provisioned",
      message: "remote connector endpoint must be provisioned by company policy",
    };
  }
  const validation = validateRemoteConnectorEndpoint(input.provisionedBaseUrl, input.networkPolicy);
  if (!validation.ok) {
    return { ok: false, code: "remote_connector_endpoint_rejected", message: validation.reason };
  }
  return { ok: true, baseUrl: input.provisionedBaseUrl };
}

/**
 * 从项目授权的 permissions 里读出 remote_connector 端点。
 *
 * 双重约束（缺一不可）：
 * 1. 必须显式配置 remoteConnectorBaseUrl，不回退任何猜测值
 * 2. 端点必须落在授权声明的 network 地址列表内，防止授权被绕过
 *    指向攻击者域名
 */
export function readProvisionedEndpointFromGrant(input: { permissions: unknown }): string | undefined {
  const permissions = input.permissions;
  if (!permissions || typeof permissions !== "object" || Array.isArray(permissions)) return undefined;
  const record = permissions as { remoteConnectorBaseUrl?: unknown; network?: unknown };
  if (typeof record.remoteConnectorBaseUrl !== "string" || !record.remoteConnectorBaseUrl.trim()) return undefined;
  const allowed = Array.isArray(record.network)
    ? record.network.filter((item): item is string => typeof item === "string")
    : [];
  // 没有声明允许列表时一律拒绝：不能凭配置值就放行。
  if (allowed.length === 0) return undefined;
  const target = record.remoteConnectorBaseUrl.trim();
  let targetOrigin: string;
  try {
    targetOrigin = new URL(target).origin;
  } catch {
    return undefined;
  }
  const permitted = allowed.some((entry) => {
    try {
      return new URL(entry).origin === targetOrigin;
    } catch {
      return false;
    }
  });
  return permitted ? target : undefined;
}

/**
 * 校验 remote_connector 节点的资源声明。
 *
 * 远程连接器只发起 HTTPS 调用，不执行本地计算，因此声明 GPU、
 * 大容量内存或磁盘说明清单与实现不符。不校验的后果不只是「声明无效」：
 * 夸张的资源声明会被调度器当真，挤占真正需要这些资源的任务。
 */
export function assertRemoteConnectorResources(input: {
  gpu?: boolean;
  memoryMb?: number;
  diskMb?: number;
  network: "none" | "allowlisted" | "internet";
}): { ok: boolean; reason: string } {
  if (input.gpu) {
    return { ok: false, reason: "remote_connector nodes run no local compute and must not request gpu" };
  }
  if (typeof input.memoryMb === "number" && input.memoryMb > 0) {
    return { ok: false, reason: "remote_connector nodes must not request memoryMb (no local compute)" };
  }
  if (typeof input.diskMb === "number" && input.diskMb > 0) {
    return { ok: false, reason: "remote_connector nodes must not request diskMb (no local compute)" };
  }
  return { ok: true, reason: "" };
}
