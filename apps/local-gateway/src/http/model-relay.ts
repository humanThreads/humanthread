import { z } from "zod";

import type { BudgetLedger } from "../model/budget-ledger";
import { createProviderAdapter, parseAnthropicMessagesRequest } from "../model/providers/index.js";
import { createModelRouteResolver } from "../model/router";
import {
  hashModelKey,
  type TemporaryKeyRequestRegistry,
  type TemporaryKeyStore,
} from "../model/temporary-key";
import type {
  ModelRouteCandidate,
  ModelRouteHealth,
  ProviderRequest,
} from "../model/types";

const frozenKeyScopeSchema = z.object({
  siteId: z.string().regex(/^[a-f0-9]{32}$/u),
  routeId: z.string().regex(/^[a-f0-9]{32}$/u),
  model: z.string().trim().min(1).max(191),
});

/**
 * Codex/Responses 客户端会带 stream、tools、store、metadata 等标准字段。
 * 中继只负责鉴权、路由与计量，不能因为多余字段就拒绝合法请求；必需字段
 * 仍然强校验，其余字段透传给上游。
 */
const requestSchema = z.object({
  model: z.string().trim().min(1).max(191),
  input: z.union([z.string().max(10_000_000), z.array(z.unknown()).max(10_000)]),
  instructions: z.string().max(1_000_000).optional(),
  reasoning: z.unknown().optional(),
  reasoningEffort: z.string().trim().min(1).max(64).optional(),
  maxOutputTokens: z.number().int().positive().max(1_000_000).optional(),
  max_output_tokens: z.number().int().positive().max(1_000_000).optional(),
  temperature: z.number().min(0).max(2).optional(),
  stream: z.boolean().optional(),
  tools: z.array(z.unknown()).max(1_000).optional(),
  tool_choice: z.unknown().optional(),
  parallel_tool_calls: z.boolean().optional(),
  store: z.boolean().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  previous_response_id: z.string().max(191).optional(),
  include: z.array(z.string().max(191)).max(100).optional(),
  text: z.unknown().optional(),
  truncation: z.string().max(64).optional(),
  user: z.string().max(191).optional(),
}).passthrough();

export interface ModelRelayInput {
  routes: readonly ModelRouteCandidate[];
  temporaryKeyStore: TemporaryKeyStore;
  temporaryKeyRequests?: TemporaryKeyRequestRegistry;
  budgetLedger: BudgetLedger;
  providerHealth?: (channelId: string) => Promise<ModelRouteHealth> | ModelRouteHealth;
  estimateCostMicroUsd: (request: ProviderRequest) => number;
  resolveUpstreamCredential: (input: {
    siteId: string;
    routeId: string;
    routeVersion: number;
    provider: string;
    model: string;
  }) => Promise<{ value: string; version: number }>;
  upstreamFetch?: typeof fetch;
  now?: () => Date;
}

export interface ModelRelay {
  handle(request: Request): Promise<Response>;
}

export function createModelRelay(input: ModelRelayInput): ModelRelay {
  const resolver = createModelRouteResolver({ candidates: input.routes });
  const upstreamFetch = input.upstreamFetch ?? fetch;
  return {
    async handle(request) {
      const token = readBearerToken(request);
      if (!token) return errorResponse(401, "gateway_model_key_invalid");
      const keyHash = hashModelKey(token);
      const key = await input.temporaryKeyStore.findActive(keyHash);
      if (!key) return errorResponse(401, "gateway_model_key_invalid");
      let lease: ReturnType<NonNullable<ModelRelayInput["temporaryKeyRequests"]>["claim"]> | undefined;
      try {
        lease = input.temporaryKeyRequests?.claim(keyHash);
      } catch {
        return errorResponse(401, "gateway_model_key_invalid");
      }
      try {
      const frozenScope = frozenKeyScopeSchema.safeParse(key);
      if (!frozenScope.success) return errorResponse(401, "gateway_model_key_invalid");

      const isAnthropicMessages = key.provider === "anthropic"
        && new URL(request.url).pathname === "/v1/messages";
      let body: ProviderRequest;
      let upstreamBody: Record<string, unknown>;
      try {
        const parsedBody: unknown = await request.json();
        if (isAnthropicMessages) {
          const anthropicRequest = parseAnthropicMessagesRequest(parsedBody);
          body = {
            model: anthropicRequest.model,
            input: renderAnthropicInput(anthropicRequest),
            maxOutputTokens: anthropicRequest.max_tokens,
            ...(anthropicRequest.system === undefined ? {} : { instructions: anthropicRequest.system }),
            ...(anthropicRequest.temperature === undefined ? {} : { temperature: anthropicRequest.temperature }),
          };
          upstreamBody = {
            model: anthropicRequest.model,
            max_tokens: anthropicRequest.max_tokens,
            messages: anthropicRequest.messages,
            ...(anthropicRequest.system === undefined ? {} : { system: anthropicRequest.system }),
            ...(anthropicRequest.temperature === undefined ? {} : { temperature: anthropicRequest.temperature }),
          };
        } else {
          const parsed = requestSchema.parse(parsedBody);
          body = {
            model: parsed.model,
            input: typeof parsed.input === "string" ? parsed.input : JSON.stringify(parsed.input),
            ...(parsed.instructions === undefined ? {} : { instructions: parsed.instructions }),
            ...(parsed.reasoningEffort === undefined ? {} : { reasoningEffort: parsed.reasoningEffort }),
            ...(parsed.maxOutputTokens === undefined ? {} : { maxOutputTokens: parsed.maxOutputTokens }),
            ...(parsed.max_output_tokens === undefined ? {} : { maxOutputTokens: parsed.max_output_tokens }),
            ...(parsed.temperature === undefined ? {} : { temperature: parsed.temperature }),
          };
          // 标准 Responses 请求里的 stream/tools/text 等字段原样透传上游，
          // 中继只改写模型标识与鉴权。
          upstreamBody = { ...(parsed as Record<string, unknown>), input: body.input };
        }
      } catch {
        return errorResponse(400, "gateway_request_invalid");
      }

      const route = resolver.resolve({
        taskId: key.taskId,
        provider: key.provider,
        requestedModel: body.model,
        routeVersion: key.routeVersion,
        priority: 0,
        ...(input.providerHealth
          ? { health: await input.providerHealth("channel-primary") }
          : {}),
      });
      if (route.outcome === "blocked") {
        return errorResponse(route.errorCode === "gateway_rate_limited" ? 429 : 503, route.errorCode);
      }
      if (!routeMatchesFrozenScope(route, frozenScope.data)) {
        return errorResponse(403, "gateway_model_scope_mismatch");
      }

      let upstreamCredential: { value: string; version: number };
      try {
        upstreamCredential = await input.resolveUpstreamCredential({
          siteId: frozenScope.data.siteId,
          routeId: frozenScope.data.routeId,
          routeVersion: route.routeVersion,
          provider: route.provider,
          model: frozenScope.data.model,
        });
      } catch (error) {
        // 凭据解析失败必须带出站点/路由/项目标识，否则线上只能看到笼统 503。
        console.log(JSON.stringify({
          event: "gateway_model_upstream_credential_failed",
          siteId: frozenScope.data.siteId,
          routeId: frozenScope.data.routeId,
          routeVersion: route.routeVersion,
          provider: route.provider,
          model: frozenScope.data.model,
          code: error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code) : "unknown",
          message: error instanceof Error ? error.message.slice(0, 200) : "credential resolution failed",
        }));
        return errorResponse(503, "gateway_upstream_authentication_unavailable");
      }

      const requestId = request.headers.get("x-request-id")?.trim() || crypto.randomUUID();
      let reservation;
      try {
        const budgetVersion = await input.budgetLedger.currentVersion(key.taskId);
        reservation = await input.budgetLedger.reserve({
          taskId: key.taskId,
          requestId,
          estimatedCostMicroUsd: input.estimateCostMicroUsd(body),
          budgetVersion,
        });
      } catch (error) {
        const code = ledgerErrorCode(error);
        return errorResponse(code === "gateway_budget_exhausted" ? 402 : 503, code);
      }

      let upstreamResponse: Response;
      try {
        upstreamResponse = await upstreamFetch(new URL(
          route.protocol === "openai_responses" ? "responses" : "messages",
          normalizeBaseUrl(route.upstreamBaseUrl),
        ), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            "x-humanthread-task": key.taskId,
            "x-humanthread-request": requestId,
            ...(route.protocol === "anthropic_messages"
              ? {
                  "x-api-key": upstreamCredential.value,
                  "anthropic-version": "2023-06-01",
                }
              : { authorization: `Bearer ${upstreamCredential.value}` }),
          },
          body: JSON.stringify(upstreamBody),
        });
      } catch {
        await input.budgetLedger.release(reservation);
        return errorResponse(503, "gateway_upstream_unavailable");
      }

      if (!upstreamResponse.ok) {
        await input.budgetLedger.release(reservation);
        return mapUpstreamFailure(upstreamResponse.status);
      }

      const contentType = upstreamResponse.headers.get("content-type") ?? "";
      const isStream = contentType.includes("text/event-stream")
        || (upstreamBody as { stream?: unknown }).stream === true;
      if (isStream) {
        // Codex/Responses 的 stream 请求返回 SSE；必须原样透传，不能按 JSON 解析。
        // 计量在流结束后用累计 usage 结算，避免把正常流式回合判成上游故障。
        const body = upstreamResponse.body;
        if (!body) {
          await input.budgetLedger.release(reservation);
          return errorResponse(503, "gateway_upstream_unavailable");
        }
        const [clientStream, ledgerStream] = body.tee();
        void (async () => {
          try {
            const text = await new Response(ledgerStream).text();
            const usage = readStreamUsage(text);
            await input.budgetLedger.settle(reservation, {
              inputTokens: usage.inputTokens,
              outputTokens: usage.outputTokens,
              costMicroUsd: calculateCost(usage, route.unitPriceMicroUsdPerMillionTokens),
              measurement: usage.measurement,
            });
          } catch {
            await input.budgetLedger.release(reservation).catch(() => undefined);
          }
        })();
        return new Response(clientStream, {
          status: upstreamResponse.status,
          headers: {
            "content-type": contentType || "text/event-stream",
            "cache-control": "no-store",
            "x-humanthread-stream": "1",
          },
        });
      }
      let payload: unknown;
      try {
        payload = await upstreamResponse.json();
      } catch {
        await input.budgetLedger.release(reservation);
        return errorResponse(503, "gateway_upstream_unavailable");
      }
      const usage = createProviderAdapter(route.protocol).readUsage(payload);
      await input.budgetLedger.settle(reservation, {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        costMicroUsd: calculateCost(usage, route.unitPriceMicroUsdPerMillionTokens),
        measurement: usage.measurement,
        ...(usage.estimatedBy === undefined ? {} : { estimatedBy: usage.estimatedBy }),
      });
      return Response.json(payload, {
        status: upstreamResponse.status,
        headers: { "cache-control": "no-store" },
      });
      } finally {
        lease?.release();
      }
    },
  };
}

function routeMatchesFrozenScope(
  route: Extract<ReturnType<ReturnType<typeof createModelRouteResolver>["resolve"]>, { outcome: "selected" }>,
  frozen: z.infer<typeof frozenKeyScopeSchema>,
): boolean {
  return route.siteId === frozen.siteId
    && route.routeId === frozen.routeId
    && route.model === frozen.model;
}

function renderAnthropicInput(request: { messages: readonly unknown[] }): string {
  return request.messages.map((_, index) => `message:${index}`).join("\n");
}

function readBearerToken(request: Request): string | null {
  const authorization = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(htmk_[A-Za-z0-9_-]{43})$/u.exec(authorization);
  return match?.[1] ?? null;
}

function normalizeBaseUrl(value: string): URL {
  const url = new URL(value);
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) {
    throw new Error("Model relay upstream URL is invalid");
  }
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url;
}

function mapUpstreamFailure(status: number): Response {
  if (status === 429) return errorResponse(429, "gateway_rate_limited");
  if (status === 402) return errorResponse(503, "gateway_budget_exhausted");
  return errorResponse(503, "gateway_upstream_unavailable");
}

function calculateCost(
  usage: { inputTokens: number; outputTokens: number },
  prices: { input: number; output: number },
): number {
  return Math.ceil((usage.inputTokens * prices.input + usage.outputTokens * prices.output) / 1_000_000);
}

function ledgerErrorCode(error: unknown): string {
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string") return error.code;
  return "gateway_budget_unavailable";
}

function errorResponse(status: number, error: string): Response {
  return Response.json({ ok: false, error }, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

/** 从 Responses/Chat 兼容 SSE 流里读出最终累计用量；缺失时退化为估算。 */
function readStreamUsage(text: string): { inputTokens: number; outputTokens: number; measurement: "exact" | "estimated" } {
  let inputTokens = 0;
  let outputTokens = 0;
  let exact = false;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const data = trimmed.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    try {
      const event = JSON.parse(data) as {
        usage?: { input_tokens?: number; output_tokens?: number };
        response?: { usage?: { input_tokens?: number; output_tokens?: number } };
      };
      const usage = event.usage ?? event.response?.usage;
      if (usage && typeof usage.input_tokens === "number" && typeof usage.output_tokens === "number") {
        inputTokens = usage.input_tokens;
        outputTokens = usage.output_tokens;
        exact = true;
      }
    } catch {
      continue;
    }
  }
  return exact
    ? { inputTokens, outputTokens, measurement: "exact" }
    : { inputTokens: Math.ceil(text.length / 4), outputTokens: 0, measurement: "estimated" };
}
