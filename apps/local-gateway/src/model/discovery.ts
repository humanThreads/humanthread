import { z } from "zod";

/**
 * 从模型站点的上游 `GET {base}/models` 拉取模型清单。
 *
 * 纯模块：不读取环境变量、不写日志、不持久化任何内容。调用方负责密钥的存取；
 * 本模块只把密钥放进发往上游的鉴权头，错误对象与返回值中都不包含密钥。
 */

export const DEFAULT_MODEL_DISCOVERY_TIMEOUT_MS = 10_000;
export const MODEL_DISCOVERY_MAX_MODELS = 1_000;

const MIN_TIMEOUT_MS = 1;
const MAX_TIMEOUT_MS = 30_000;
const ANTHROPIC_VERSION = "2023-06-01";

export type ModelDiscoveryProtocol = "openai_responses" | "anthropic_messages";

export type ModelDiscoveryErrorCode =
  | "model_discovery_invalid_request"
  | "model_discovery_authentication_failed"
  | "model_discovery_rate_limited"
  | "model_discovery_unreachable"
  | "model_discovery_invalid_response"
  | "model_discovery_empty";

export class ModelDiscoveryError extends Error {
  constructor(readonly code: ModelDiscoveryErrorCode) {
    // 只保留稳定 code，避免把上游响应体、URL 或密钥带进错误文本。
    super(code);
    this.name = "ModelDiscoveryError";
  }
}

export interface DiscoveredModel {
  model: string;
  displayName: string;
}

export interface ModelDiscoveryInput {
  endpoint: string;
  protocol: ModelDiscoveryProtocol;
  apiKey: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface ModelDiscoveryResult {
  models: DiscoveredModel[];
}

const inputSchema = z.object({
  endpoint: z.string().trim().min(1).max(2_048),
  protocol: z.enum(["openai_responses", "anthropic_messages"]),
  apiKey: z.string().min(1).max(1_048_576),
  timeoutMs: z.number().int().min(MIN_TIMEOUT_MS).max(MAX_TIMEOUT_MS).optional(),
  fetchImpl: z.custom<typeof fetch>().optional(),
}).strict();

export async function discoverModels(input: ModelDiscoveryInput): Promise<ModelDiscoveryResult> {
  let parsed: z.infer<typeof inputSchema>;
  try {
    parsed = inputSchema.parse(input);
  } catch {
    throw new ModelDiscoveryError("model_discovery_invalid_request");
  }
  const baseUrl = parseEndpoint(parsed.endpoint);
  const timeoutMs = parsed.timeoutMs ?? DEFAULT_MODEL_DISCOVERY_TIMEOUT_MS;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  timeout.unref?.();
  try {
    let response: Response;
    try {
      response = await (parsed.fetchImpl ?? fetch)(new URL("models", baseUrl), {
        method: "GET",
        redirect: "error",
        signal: controller.signal,
        headers: discoveryHeaders(parsed.protocol, parsed.apiKey),
      });
    } catch {
      throw new ModelDiscoveryError("model_discovery_unreachable");
    }
    if (!response.ok) throw new ModelDiscoveryError(mapStatus(response.status));

    let payload: unknown;
    try {
      payload = JSON.parse(await response.text());
    } catch {
      throw new ModelDiscoveryError(
        controller.signal.aborted ? "model_discovery_unreachable" : "model_discovery_invalid_response",
      );
    }
    return { models: normalizeModels(payload) };
  } finally {
    clearTimeout(timeout);
  }
}

function discoveryHeaders(
  protocol: ModelDiscoveryProtocol,
  apiKey: string,
): Record<string, string> {
  if (protocol === "anthropic_messages") {
    return {
      "x-api-key": apiKey,
      "anthropic-version": ANTHROPIC_VERSION,
      accept: "application/json",
    };
  }
  return {
    authorization: `Bearer ${apiKey}`,
    accept: "application/json",
  };
}

function parseEndpoint(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ModelDiscoveryError("model_discovery_invalid_request");
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) {
    throw new ModelDiscoveryError("model_discovery_invalid_request");
  }
  // 与站点探测保持一致：`https://host/v1` 与 `https://host/v1/` 都必须请求 `/v1/models`。
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url;
}

function mapStatus(status: number): ModelDiscoveryErrorCode {
  if (status === 401 || status === 403) return "model_discovery_authentication_failed";
  if (status === 429) return "model_discovery_rate_limited";
  // 5xx 表示上游暂时不可用；其他 4xx（404/400 等）更像地址或响应约定不匹配。
  if (status >= 500) return "model_discovery_unreachable";
  return "model_discovery_invalid_response";
}

function normalizeModels(payload: unknown): DiscoveredModel[] {
  const items = extractItems(payload);
  if (items.length === 0) throw new ModelDiscoveryError("model_discovery_empty");
  const byModel = new Map<string, DiscoveredModel>();
  for (const item of items) {
    const model = readModel(item);
    if (!byModel.has(model.model)) byModel.set(model.model, model);
  }
  return [...byModel.values()]
    .sort((left, right) => left.model < right.model ? -1 : left.model > right.model ? 1 : 0)
    .slice(0, MODEL_DISCOVERY_MAX_MODELS);
}

function extractItems(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === "object") {
    const record = payload as Record<string, unknown>;
    const candidate = record.data ?? record.models;
    if (Array.isArray(candidate)) return candidate;
  }
  throw new ModelDiscoveryError("model_discovery_invalid_response");
}

function readModel(item: unknown): DiscoveredModel {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    throw new ModelDiscoveryError("model_discovery_invalid_response");
  }
  const record = item as Record<string, unknown>;
  const model = firstNonEmpty(record.id) ?? firstNonEmpty(record.model) ?? firstNonEmpty(record.name);
  if (!model) throw new ModelDiscoveryError("model_discovery_invalid_response");
  return {
    model,
    displayName: firstNonEmpty(record.display_name) ?? firstNonEmpty(record.name) ?? model,
  };
}

function firstNonEmpty(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 191 ? trimmed : null;
}
