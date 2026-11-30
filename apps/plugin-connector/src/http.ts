import { ConnectorError, upstreamFailure, type ConnectorContext } from "./contract";

export interface UpstreamRequest {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  url: string;
  headers?: Record<string, string>;
  body?: unknown;
}

/**
 * 统一的脱敏上游调用。
 *
 * 只做四件事：设超时、附凭据、按状态码分类失败、解析 JSON。
 * 任何失败都不把上游响应体带出去——响应体里可能含内部地址、错误堆栈或回显凭据。
 */
export async function callUpstream<T>(
  request: UpstreamRequest,
  context: ConnectorContext,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), context.timeoutMs);
  let response: Response;
  try {
    response = await context.fetchImpl(request.url, {
      method: request.method,
      headers: {
        accept: "application/json",
        ...(request.body === undefined ? {} : { "content-type": "application/json" }),
        ...request.headers,
      },
      ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
      signal: controller.signal,
    });
  } catch (error) {
    const aborted = error instanceof Error && error.name === "AbortError";
    throw new ConnectorError(
      aborted ? "connector_timeout" : "connector_upstream_unavailable",
      aborted ? "upstream did not respond in time" : "upstream is unreachable",
    );
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    throw upstreamFailure(response.status);
  }

  const text = await response.text();
  if (!text.trim()) return null as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ConnectorError("connector_response_invalid", "upstream did not return JSON");
  }
}

/** 只保留字符串字段，避免把上游对象原样透传给插件。 */
export function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
