import { z } from "zod";

export const providerProtocolSchema = z.enum([
  "openai_responses",
  "anthropic_messages",
]);

export const modelRouteHealthSchema = z.object({
  state: z.enum(["healthy", "rate_limited", "unavailable", "unknown"]),
  upstreamStatus: z.number().int().min(100).max(599).optional(),
  observedAt: z.union([z.date(), z.iso.datetime({ offset: true })]),
}).strict();

const tokenPriceSchema = z.object({
  input: z.number().int().nonnegative(),
  output: z.number().int().nonnegative(),
}).strict();

export const routeCandidateSchema = z.object({
  channelId: z.string().trim().min(1).max(191),
  siteId: z.string().regex(/^[a-f0-9]{32}$/u).optional(),
  routeId: z.string().regex(/^[a-f0-9]{32}$/u).optional(),
  provider: z.string().trim().min(1).max(64),
  protocol: providerProtocolSchema,
  model: z.string().trim().min(1).max(191),
  priority: z.number().int().nonnegative(),
  sameModelCompatible: z.boolean(),
  routeVersion: z.number().int().positive(),
  upstreamBaseUrl: z.url().max(2_048),
  unitPriceMicroUsdPerMillionTokens: tokenPriceSchema,
}).strict();

export const modelRouteRequestSchema = z.object({
  taskId: z.string().trim().min(1).max(191),
  provider: z.string().trim().min(1).max(64),
  requestedModel: z.string().trim().min(1).max(191),
  routeVersion: z.number().int().positive(),
  priority: z.number().int().nonnegative().default(0),
  health: modelRouteHealthSchema.optional(),
}).strict();

export type ProviderProtocol = z.infer<typeof providerProtocolSchema>;
export type ModelRouteHealth = z.infer<typeof modelRouteHealthSchema>;
export type ModelRouteCandidate = z.infer<typeof routeCandidateSchema>;
export type ModelRouteRequest = z.input<typeof modelRouteRequestSchema>;

export type ModelRouteDecision =
  | {
      outcome: "selected";
      channelId: string;
      siteId?: string;
      routeId?: string;
      provider: string;
      protocol: ProviderProtocol;
      model: string;
      routeVersion: number;
      upstreamBaseUrl: string;
      unitPriceMicroUsdPerMillionTokens: { input: number; output: number };
    }
  | {
      outcome: "blocked";
      reason: "rate_limited" | "upstream_unavailable";
      errorCode: "gateway_rate_limited" | "gateway_upstream_unavailable";
    };

export interface ProviderRequest {
  model: string;
  input: string;
  instructions?: string | undefined;
  reasoningEffort?: string | undefined;
  maxOutputTokens?: number | undefined;
  temperature?: number | undefined;
}

export type AnthropicContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: string; data: string } };

export interface AnthropicMessage {
  role: "user" | "assistant";
  content: string | readonly AnthropicContentBlock[];
}

export interface AnthropicMessagesRequest {
  model: string;
  max_tokens: number;
  messages: readonly AnthropicMessage[];
  system?: string | undefined;
  temperature?: number | undefined;
}

export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  measurement: "exact" | "estimated";
  estimatedBy?: string;
}
