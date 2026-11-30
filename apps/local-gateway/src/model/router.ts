import {
  modelRouteRequestSchema,
  routeCandidateSchema,
  type ModelRouteCandidate,
  type ModelRouteDecision,
  type ModelRouteRequest,
} from "./types";

const HIGH_PRIORITY_THRESHOLD = 10;

export function createModelRouteResolver(input: { candidates: readonly ModelRouteCandidate[] }) {
  const candidates = input.candidates.map((candidate) => routeCandidateSchema.parse(candidate));

  return {
    resolve(rawRequest: ModelRouteRequest): ModelRouteDecision {
      const request = modelRouteRequestSchema.parse(rawRequest);
      // provider 存在两套命名：模型站点表用执行器名（codex/claude/deepseek），
      // 中继请求用协议名（openai/anthropic）。两者等价时都必须能匹配，
      // 否则冻结密钥里的执行器名会解析不到任何候选而直接 503。
      const providerEquivalent = (candidate: string): boolean => (
        candidate === request.provider
        || candidate === `${request.provider}:${request.requestedModel}`
        || agentProviderForRelayProvider(candidate) === request.provider
        || agentProviderForRelayProvider(request.provider) === candidate
      );
      const matching = candidates
        .filter((candidate) => candidate.routeVersion === request.routeVersion
          && providerEquivalent(candidate.provider)
          && candidate.model === request.requestedModel)
        .sort(compareCandidates);
      if (matching.length === 0) return unavailable();

      const health = request.health;
      if (!health || health.state === "healthy" || health.state === "unknown") {
        return selected(matching[0]!);
      }
      if (health.state === "unavailable") return unavailable();

      if (request.priority < HIGH_PRIORITY_THRESHOLD) {
        return {
          outcome: "blocked",
          reason: "rate_limited",
          errorCode: "gateway_rate_limited",
        };
      }
      const fallback = matching.find((candidate) => candidate.sameModelCompatible);
      return fallback ? selected(fallback) : {
        outcome: "blocked",
        reason: "rate_limited",
        errorCode: "gateway_rate_limited",
      };
    },
  };
}

function compareCandidates(left: ModelRouteCandidate, right: ModelRouteCandidate): number {
  return left.priority - right.priority
    || Number(left.sameModelCompatible) - Number(right.sameModelCompatible)
    || left.channelId.localeCompare(right.channelId);
}

function selected(candidate: ModelRouteCandidate): ModelRouteDecision {
  return {
    outcome: "selected",
    channelId: candidate.channelId,
    ...(candidate.siteId === undefined ? {} : { siteId: candidate.siteId }),
    ...(candidate.routeId === undefined ? {} : { routeId: candidate.routeId }),
    provider: candidate.provider,
    protocol: candidate.protocol,
    model: candidate.model,
    routeVersion: candidate.routeVersion,
    upstreamBaseUrl: candidate.upstreamBaseUrl,
    unitPriceMicroUsdPerMillionTokens: candidate.unitPriceMicroUsdPerMillionTokens,
  };
}

function unavailable(): ModelRouteDecision {
  return {
    outcome: "blocked",
    reason: "upstream_unavailable",
    errorCode: "gateway_upstream_unavailable",
  };
}

function agentProviderForRelayProvider(provider: string): string {
  if (provider === "openai") return "codex";
  if (provider === "anthropic") return "claude";
  return provider;
}
