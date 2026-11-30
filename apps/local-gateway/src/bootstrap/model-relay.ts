import { createModelRelay, type ModelRelay } from "../http/model-relay.js";
import { createSqliteBudgetLedger } from "../model/budget-ledger";
import { readModelRelayConfig } from "../model/config";
import type { ModelSiteStore } from "../model/site-store";
import {
  createSqliteTemporaryKeyStore,
  type TemporaryKeyRequestRegistry,
  type TemporaryKeyStore,
} from "../model/temporary-key";
import type { ModelRouteCandidate } from "../model/types";
import type { GatewayDatabase } from "../persistence/sqlite";
import { deriveGatewayPersistenceId } from "../persistence/gateway-id";
import type { CredentialEncryptionKey } from "../vault/crypto";
import type { VaultStore } from "../vault/store";

export interface ModelRelayBootstrap {
  modelRelay: ModelRelay | null;
  routes: readonly ModelRouteCandidate[];
}

export async function initializeModelRelay(input: {
  database: GatewayDatabase;
  configFile: string | null;
  upstreamFetch?: typeof fetch;
  vault?: VaultStore;
  masterKey?: CredentialEncryptionKey;
  companyId?: string;
  sites?: ModelSiteStore;
  temporaryKeyStore?: TemporaryKeyStore;
  temporaryKeyRequests?: TemporaryKeyRequestRegistry;
  haGroupId?: string;
  projectIds?: readonly string[];
}): Promise<ModelRelayBootstrap> {
  if (input.sites) {
    if (!input.vault || !input.masterKey || !input.companyId || !input.haGroupId) {
      throw new Error("gateway_model_site_relay_dependencies_missing");
    }
    const projectIds = input.projectIds ?? [];
    const siteRoutes = projectIds.length === 0
      ? await input.sites.listAllEnabledRoutes()
      : (await Promise.all(projectIds.map((projectId) => input.sites!.listEnabledRoutes({
          companyId: input.companyId!,
          haGroupId: input.haGroupId!,
          projectId,
        })))).flat();
    if (siteRoutes.length === 0) return { modelRelay: null, routes: [] };
    const routes = siteRoutes.map((route) => ({
      channelId: route.routeId,
      siteId: route.siteId,
      routeId: route.routeId,
      provider: siteRoutes.find((candidate) => candidate.siteId === route.siteId)?.protocol === "anthropic_messages"
        ? "anthropic"
        : "openai",
      protocol: route.protocol,
      model: route.model,
      priority: route.priority,
      sameModelCompatible: route.sameModelCompatible,
      routeVersion: route.routeVersion,
      upstreamBaseUrl: route.upstreamBaseUrl,
      unitPriceMicroUsdPerMillionTokens: { input: 1, output: 1 },
    }));
    const temporaryKeyStore = input.temporaryKeyStore ?? createSqliteTemporaryKeyStore(input.database);
    return {
      modelRelay: createModelRelay({
        routes,
        temporaryKeyStore,
        ...(input.temporaryKeyRequests ? { temporaryKeyRequests: input.temporaryKeyRequests } : {}),
        budgetLedger: createSqliteBudgetLedger(input.database),
        estimateCostMicroUsd: estimateRequestCostMicroUsd,
        resolveUpstreamCredential: async ({ siteId, routeId, routeVersion, provider, model }) => {
          const route = siteRoutes.find((candidate) => candidate.siteId === siteId
            && candidate.routeId === routeId
            && candidate.routeVersion === routeVersion
            && candidate.model === model);
          if (!route) throw new Error("gateway_model_route_unavailable");
          const projectId = input.database.queryOne(`
            SELECT project_ref FROM gateway_project_bindings
            WHERE company_digest = ? AND ha_group_digest = ? AND project_digest = ? AND status = 'active'
          `,
          deriveGatewayPersistenceId("company", input.companyId!),
          deriveGatewayPersistenceId("ha-group", input.haGroupId!),
          route.projectDigest,
          )?.project_ref;
          if (typeof projectId !== "string") throw new Error("gateway_model_project_unbound");
          // 中继把 provider 映射成 openai/anthropic，但模型站点与路由表存的是
          // 执行器命名（codex/claude）；查凭据必须用站点表里的原始命名。
          return input.sites!.secretForRoute({
            companyId: input.companyId!,
            haGroupId: input.haGroupId!,
            projectId,
            siteId,
            routeId,
            routeVersion,
            provider: route.provider,
            model,
          });
        },
        ...(input.upstreamFetch ? { upstreamFetch: input.upstreamFetch } : {}),
      }),
      routes,
    };
  }
  if (!input.configFile) return { modelRelay: null, routes: [] };
  const config = await readModelRelayConfig(input.configFile);
  if (!config) return { modelRelay: null, routes: [] };
  const temporaryKeyStore = input.temporaryKeyStore ?? createSqliteTemporaryKeyStore(input.database);
  return {
    modelRelay: createModelRelay({
    routes: config.routes,
    temporaryKeyStore,
    ...(input.temporaryKeyRequests ? { temporaryKeyRequests: input.temporaryKeyRequests } : {}),
    budgetLedger: createSqliteBudgetLedger(input.database),
    estimateCostMicroUsd: estimateRequestCostMicroUsd,
    resolveUpstreamCredential: async () => {
      throw new Error("gateway_upstream_credential_store_not_configured");
    },
    ...(input.upstreamFetch ? { upstreamFetch: input.upstreamFetch } : {}),
    }),
    routes: config.routes,
  };
}

export function estimateRequestCostMicroUsd(request: {
  input: string;
  maxOutputTokens?: number | undefined;
}): number {
  const inputTokens = Math.ceil(request.input.length / 4);
  const outputTokens = request.maxOutputTokens ?? Math.min(4_096, Math.max(256, inputTokens));
  return inputTokens + outputTokens;
}
