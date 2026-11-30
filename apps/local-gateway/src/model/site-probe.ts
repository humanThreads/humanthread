export type ModelSiteProbeOutcome =
  | "healthy"
  | "unreachable"
  | "authentication_failed"
  | "rate_limited"
  | "model_not_found"
  | "unknown";

export interface ModelSiteProbeResult {
  outcome: ModelSiteProbeOutcome;
  httpStatus: number | null;
  latencyMs: number;
  errorCode: string | null;
}

export async function probeModelSite(input: {
  endpoint: string;
  protocol: "openai_responses" | "anthropic_messages";
  apiKey: string;
  model: string;
  timeoutMs: number;
  fetch?: typeof fetch;
  now?: () => number;
}): Promise<ModelSiteProbeResult> {
  const startedAt = (input.now ?? Date.now)();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), input.timeoutMs);
  timeout.unref?.();
  try {
    const endpoint = new URL(
      input.protocol === "openai_responses" ? "models" : "models",
      normalizeBaseUrl(input.endpoint),
    );
    const response = await (input.fetch ?? fetch)(endpoint, {
      method: "GET",
      headers: input.protocol === "anthropic_messages"
        ? { "x-api-key": input.apiKey, "anthropic-version": "2023-06-01", accept: "application/json" }
        : { authorization: `Bearer ${input.apiKey}`, accept: "application/json" },
      signal: controller.signal,
    });
    const latencyMs = Math.max(0, (input.now ?? Date.now)() - startedAt);
    if (response.status >= 200 && response.status < 300) {
      return { outcome: "healthy", httpStatus: response.status, latencyMs, errorCode: null };
    }
    return {
      outcome: classifyStatus(response.status),
      httpStatus: response.status,
      latencyMs,
      errorCode: `upstream_http_${response.status}`,
    };
  } catch (error) {
    return {
      outcome: "unreachable",
      httpStatus: null,
      latencyMs: Math.max(0, (input.now ?? Date.now)() - startedAt),
      errorCode: error instanceof Error && error.name === "AbortError"
        ? "upstream_timeout"
        : "upstream_unreachable",
    };
  } finally {
    clearTimeout(timeout);
  }
}

function classifyStatus(status: number): ModelSiteProbeOutcome {
  if (status === 401 || status === 403) return "authentication_failed";
  if (status === 404) return "model_not_found";
  if (status === 429) return "rate_limited";
  return "unknown";
}

function normalizeBaseUrl(value: string): URL {
  const url = new URL(value);
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) {
    throw new Error("Model site endpoint is invalid");
  }
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url;
}
