import { z } from "zod";

import type {
  AnthropicMessagesRequest,
  ModelUsage,
  ProviderProtocol,
  ProviderRequest,
} from "../types";

const providerRequestSchema = z.object({
  model: z.string().trim().min(1).max(191),
  input: z.string().max(10_000_000),
  instructions: z.string().max(1_000_000).optional(),
  reasoningEffort: z.string().trim().min(1).max(64).optional(),
  maxOutputTokens: z.number().int().positive().max(1_000_000).optional(),
  temperature: z.number().min(0).max(2).optional(),
}).strict();

export interface ProviderAdapter {
  toUpstream(request: ProviderRequest): Record<string, unknown>;
  readUsage(payload: unknown): ModelUsage;
}

const anthropicContentBlockSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("text"),
    text: z.string().max(10_000_000),
  }).strict(),
  z.object({
    type: z.literal("image"),
    source: z.object({
      type: z.literal("base64"),
      media_type: z.enum(["image/jpeg", "image/png", "image/gif", "image/webp"]),
      data: z.string().min(1).max(14_000_000),
    }).strict(),
  }).strict(),
]);

const anthropicMessagesRequestSchema = z.object({
  model: z.string().trim().min(1).max(191),
  max_tokens: z.number().int().positive().max(1_000_000),
  messages: z.array(z.object({
    role: z.enum(["user", "assistant"]),
    content: z.union([
      z.string().max(10_000_000),
      z.array(anthropicContentBlockSchema).min(1).max(1_000),
    ]),
  }).strict()).min(1).max(1_000),
  system: z.string().max(1_000_000).optional(),
  temperature: z.number().min(0).max(1).optional(),
}).strict();

export function createProviderAdapter(protocol: ProviderProtocol): ProviderAdapter {
  if (protocol === "openai_responses") return openAiResponsesAdapter;
  if (protocol === "anthropic_messages") return anthropicMessagesAdapter;
  throw new Error("Unsupported provider protocol");
}

export function parseAnthropicMessagesRequest(rawRequest: unknown): AnthropicMessagesRequest {
  return anthropicMessagesRequestSchema.parse(rawRequest);
}

const openAiResponsesAdapter: ProviderAdapter = {
  toUpstream(rawRequest) {
    const request = parseRequest(rawRequest);
    if (request.temperature !== undefined) {
      throw new Error("OpenAI Responses adapter does not support temperature");
    }
    return {
      model: request.model,
      input: request.input,
      ...(request.instructions === undefined ? {} : { instructions: request.instructions }),
      ...(request.reasoningEffort === undefined
        ? {}
        : { reasoning: { effort: request.reasoningEffort } }),
      ...(request.maxOutputTokens === undefined
        ? {}
        : { max_output_tokens: request.maxOutputTokens }),
    };
  },
  readUsage(payload) {
    const usage = readObjectUsage(payload, (value) => ({
      inputTokens: value.input_tokens,
      outputTokens: value.output_tokens,
    }));
    return usage;
  },
};

const anthropicMessagesAdapter: ProviderAdapter = {
  toUpstream(rawRequest) {
    const request = parseRequest(rawRequest);
    if (request.reasoningEffort !== undefined) {
      throw new Error("Anthropic Messages adapter does not support reasoningEffort without an explicit mapping");
    }
    return {
      model: request.model,
      ...(request.instructions === undefined ? {} : { system: request.instructions }),
      messages: [{ role: "user", content: request.input }],
      ...(request.maxOutputTokens === undefined ? {} : { max_tokens: request.maxOutputTokens }),
      ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
    };
  },
  readUsage(payload) {
    return readObjectUsage(payload, (value) => ({
      inputTokens: value.input_tokens,
      outputTokens: value.output_tokens,
    }));
  },
};

function parseRequest(input: ProviderRequest): z.infer<typeof providerRequestSchema> {
  const result = providerRequestSchema.safeParse(input);
  if (!result.success) throw new Error("unsupported provider request field");
  return result.data;
}

function readObjectUsage(
  payload: unknown,
  read: (usage: {
    input_tokens?: number | undefined;
    output_tokens?: number | undefined;
  }) => { inputTokens?: number | undefined; outputTokens?: number | undefined },
): ModelUsage {
  if (!payload || typeof payload !== "object" || !("usage" in payload)) {
    return { inputTokens: 0, outputTokens: 0, measurement: "estimated", estimatedBy: "token_estimate_v1" };
  }
  const parsed = upstreamUsageSchema.safeParse(payload.usage);
  if (!parsed.success) {
    return { inputTokens: 0, outputTokens: 0, measurement: "estimated", estimatedBy: "token_estimate_v1" };
  }
  const usage = read(parsed.data);
  const exact = usage.inputTokens !== undefined && usage.outputTokens !== undefined;
  return {
    inputTokens: usage.inputTokens ?? 0,
    outputTokens: usage.outputTokens ?? 0,
    measurement: exact ? "exact" : "estimated",
    ...(exact ? {} : { estimatedBy: "token_estimate_v1" }),
  };
}

const upstreamUsageSchema = z.object({
  input_tokens: z.number().int().nonnegative().optional(),
  output_tokens: z.number().int().nonnegative().optional(),
  input_tokens_details: z.unknown().optional(),
}).passthrough();
