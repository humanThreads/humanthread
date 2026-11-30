import { createPublicKey, type KeyObject } from "node:crypto";

import type { GatewayDatabase } from "../persistence/sqlite";
import type { ModelSiteStore } from "../model/site-store";
import type { ProjectBindingStore } from "../model/project-bindings";
import type { CredentialEncryptionKey } from "../vault/crypto";
import type { VaultStore } from "../vault/store";
import type { GatewaySettingsStore } from "./store";
import type { ManagementSessionStore } from "./management-session";
import type { LaunchTicketStore } from "./launch-ticket";
import { attestLaunchTicket, consumeLaunchTicket } from "./launch-ticket";
import {
  handleManagementHttpRequest,
  handleManagementSettingsRequest,
  handleWorkerImageSelectionRequest,
  readManagementSession,
  type ManagementHttpDependencies,
} from "./management-http";
import { handleManagementModelSitesRequest } from "./management-model-sites";
import { handleManagementCredentialsRequest } from "./management-credentials";
import {
  acceptsLogsJson,
  loadManagementLogsView,
  type ManagementLogsSource,
} from "./management-logs";
import {
  fetchAvailableWorkerImageVersions,
  type WorkerImageCatalogSource,
} from "../version/worker-image-catalog";

export interface GatewayPlatformDiscovery {
  version: 1;
  algorithm: "Ed25519";
  keyId: string;
  publicKeyJwk: {
    kty: "OKP";
    crv: "Ed25519";
    x: string;
  };
}

export interface ManagementRouteDependencies {
  database: GatewayDatabase;
  settings: GatewaySettingsStore;
  ticketStore: LaunchTicketStore;
  sessionStore: ManagementSessionStore;
  scope: ManagementHttpDependencies["scope"];
  gatewayPublicKey: KeyObject;
  gatewayPrivateKey: KeyObject;
  apiBaseUrl: string;
  fetch?: typeof fetch;
  discoveryFetch?: typeof fetch;
  modelSites?: ModelSiteStore;
  vault?: VaultStore;
  projectBindings?: ProjectBindingStore;
  credentialMasterKey?: CredentialEncryptionKey;
  onModelSiteChanged?: (input: {
    siteId: string;
    reason: "created" | "updated" | "rotated" | "enabled" | "disabled" | "deleted";
  }) => Promise<void>;
  onCredentialChanged?: () => Promise<void>;
  workerImages?: () => Promise<WorkerImageCatalogSource[]>;
  fallbackWorkerRuntime?: import("../config").GatewayWorkerRuntimeConfig | null;
  /** 控制台日志中心数据源（runtime.logs）；未注入时 JSON 接口返回 503。 */
  logs?: ManagementLogsSource;
  now?: () => Date;
}

export function createGatewayManagementRouteDependencies(
  input: ManagementRouteDependencies,
): ManagementRouteDependencies {
  return input;
}

export async function managementSessionForRequest(
  request: Request,
  dependencies: ManagementRouteDependencies,
): Promise<ReturnType<typeof readManagementSession>> {
  return readManagementSession(request, {
    scope: dependencies.scope,
    sessionStore: dependencies.sessionStore,
    now: dependencies.now ?? (() => new Date()),
  });
}

export async function handleGatewayManagementRoute(
  request: Request,
  dependencies: ManagementRouteDependencies,
): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname === "/management/logs"
    && acceptsLogsJson(request.headers.get("accept"), url.searchParams.get("format"))) {
    const session = await managementSessionForRequest(request, dependencies);
    if (!session) return managementAuthenticationRequired();
    if (!dependencies.logs) return logsIndexUnavailable();
    try {
      const view = await loadManagementLogsView({
        logs: dependencies.logs,
        url,
        ...(dependencies.now ? { now: dependencies.now } : {}),
      });
      return Response.json({ ok: true, view }, { headers: { "cache-control": "no-store" } });
    } catch {
      return Response.json({
        ok: false,
        errorCode: "gateway_logs_read_failed",
        message: "日志索引读取失败",
      }, { status: 503, headers: { "cache-control": "no-store" } });
    }
  }
  if (url.pathname === "/management/model-sites" || url.pathname.startsWith("/management/model-sites/")) {
    if (!dependencies.modelSites) return unknownManagementRoute();
    return handleManagementModelSitesRequest(request, {
      session: await managementSessionForRequest(request, dependencies),
      store: dependencies.modelSites,
      ...(dependencies.discoveryFetch ? { discoveryFetch: dependencies.discoveryFetch } : {}),
      ...(dependencies.onModelSiteChanged
        ? { onChanged: dependencies.onModelSiteChanged }
        : {}),
    });
  }
  if (url.pathname === "/management/credentials" || url.pathname.startsWith("/management/credentials/")) {
    if (!dependencies.vault || !dependencies.projectBindings || !dependencies.credentialMasterKey) {
      return unknownManagementRoute();
    }
    return handleManagementCredentialsRequest(request, {
      session: await managementSessionForRequest(request, dependencies),
      vault: dependencies.vault,
      projectBindings: dependencies.projectBindings,
      masterKey: dependencies.credentialMasterKey,
      ...(dependencies.onCredentialChanged
        ? { onChanged: dependencies.onCredentialChanged }
        : {}),
    });
  }
  if (request.method === "POST" && url.pathname === "/management/session") {
    let grant: string;
    try {
      const body = await request.clone().json() as Record<string, unknown>;
      grant = typeof body.ticket === "string" ? body.ticket : "";
      attestLaunchTicket(grant, dependencies.gatewayPrivateKey);
    } catch {
      return invalidLaunchTicket();
    }

    let platformPublicKey = cachedPlatformPublicKey(dependencies);
    if (!platformPublicKey) {
      try {
        platformPublicKey = await refreshPlatformPublicKey(dependencies);
      } catch {
        return platformKeyUnavailable();
      }
    }
    let ticket = attestLaunchTicket(grant, dependencies.gatewayPrivateKey);
    let probe = validateTicket(ticket, platformPublicKey, dependencies);
    if (!probe.ok && probe.code === "launch_ticket_invalid") {
      try {
        platformPublicKey = await refreshPlatformPublicKey(dependencies);
      } catch {
        return platformKeyUnavailable();
      }
      ticket = attestLaunchTicket(grant, dependencies.gatewayPrivateKey);
      probe = validateTicket(ticket, platformPublicKey, dependencies);
    }
    if (!probe.ok) return invalidLaunchTicket(probe.code);

    return handleManagementHttpRequest(request, {
      platformPublicKey,
      gatewayPublicKey: dependencies.gatewayPublicKey,
      gatewayPrivateKey: dependencies.gatewayPrivateKey,
      scope: dependencies.scope,
      ticketStore: dependencies.ticketStore,
      sessionStore: dependencies.sessionStore,
      settings: dependencies.settings,
      workerImages: workerImageCatalog(dependencies),
      now: dependencies.now ?? (() => new Date()),
      ticketClock: dependencies.now ?? (() => new Date()),
    });
  }

  if (request.method === "PUT" && url.pathname === "/management/worker-image") {
    return handleWorkerImageSelectionRequest(request, {
      scope: dependencies.scope,
      sessionStore: dependencies.sessionStore,
      settings: dependencies.settings,
      workerImages: workerImageCatalog(dependencies),
      ...(dependencies.fallbackWorkerRuntime === undefined ? {} : { fallbackWorkerRuntime: dependencies.fallbackWorkerRuntime }),
      now: dependencies.now ?? (() => new Date()),
    });
  }

  return handleManagementSettingsRequest(request, {
    scope: dependencies.scope,
    sessionStore: dependencies.sessionStore,
    settings: dependencies.settings,
    workerImages: workerImageCatalog(dependencies),
    now: dependencies.now ?? (() => new Date()),
  });
}

function workerImageCatalog(
  dependencies: ManagementRouteDependencies,
): () => Promise<WorkerImageCatalogSource[]> {
  return dependencies.workerImages ?? (async () => {
    const gatewayId = dependencies.database.getMeta("platform.nodeId");
    if (!gatewayId) {
      throw Object.assign(new Error("Gateway registration is required"), {
        code: "worker_image_catalog_unavailable",
      });
    }
    return fetchAvailableWorkerImageVersions({
      platformUrl: dependencies.apiBaseUrl,
      companyId: dependencies.scope.companyId,
      database: dependencies.database,
      gatewayId,
      privateKey: dependencies.gatewayPrivateKey,
      ...(dependencies.fetch ? { fetch: dependencies.fetch } : {}),
      ...(dependencies.now ? { now: dependencies.now } : {}),
    });
  });
}

function managementAuthenticationRequired(): Response {
  return Response.json({
    ok: false,
    errorCode: "management_authentication_required",
    message: "需要有效的管理入口会话",
  }, { status: 401, headers: { "cache-control": "no-store" } });
}

function logsIndexUnavailable(): Response {
  return Response.json({
    ok: false,
    errorCode: "gateway_logs_index_unavailable",
    message: "日志索引未接入运行时",
  }, { status: 503, headers: { "cache-control": "no-store" } });
}

function unknownManagementRoute(): Response {
  return Response.json({ ok: false, errorCode: "not_found", message: "管理接口不存在" }, {
    status: 404,
    headers: { "cache-control": "no-store" },
  });
}

function cachedPlatformPublicKey(dependencies: ManagementRouteDependencies): KeyObject | null {
  const raw = dependencies.database.getMeta("management.platformKey");
  if (raw) {
    try {
      const cached = discoverySchema(JSON.parse(raw));
      return createPublicKey({ key: cached.publicKeyJwk, format: "jwk" });
    } catch {
      dependencies.database.setMeta("management.platformKey", "");
    }
  }
  return null;
}

async function refreshPlatformPublicKey(dependencies: ManagementRouteDependencies): Promise<KeyObject> {
  const endpoint = new URL("/api/gateway/management-key", dependencies.apiBaseUrl).toString();
  const response = await (dependencies.fetch ?? fetch)(endpoint, {
    headers: { accept: "application/json" },
  });
  if (!response.ok) throw new Error("gateway_management_key_unavailable");
  const payload = discoverySchema(await response.json());
  const publicKey = createPublicKey({ key: payload.publicKeyJwk, format: "jwk" });
  dependencies.database.setMeta("management.platformKey", JSON.stringify(payload));
  return publicKey;
}

function validateTicket(
  ticket: string,
  platformPublicKey: KeyObject,
  dependencies: ManagementRouteDependencies,
) {
  return consumeLaunchTicket({
    ticket,
    platformPublicKey,
    gatewayPublicKey: dependencies.gatewayPublicKey,
    store: { consume: () => true },
    ...dependencies.scope,
    purpose: "admin",
    now: (dependencies.now ?? (() => new Date()))(),
    clock: dependencies.now ?? (() => new Date()),
  });
}

function invalidLaunchTicket(errorCode = "launch_ticket_invalid"): Response {
  return Response.json({
    ok: false,
    errorCode,
    message: "管理入口票据无效或已过期",
  }, { status: 401, headers: { "cache-control": "no-store" } });
}

function platformKeyUnavailable(): Response {
  return Response.json({
    ok: false,
    errorCode: "gateway_management_key_unavailable",
    message: "平台管理入口暂不可用",
  }, { status: 503, headers: { "cache-control": "no-store" } });
}

function discoverySchema(value: unknown): GatewayPlatformDiscovery {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("gateway_management_key_invalid");
  }
  const record = value as Record<string, unknown>;
  const jwk = record.publicKeyJwk;
  if (record.version !== 1 || record.algorithm !== "Ed25519"
    || typeof record.keyId !== "string" || !record.keyId
    || !jwk || typeof jwk !== "object" || Array.isArray(jwk)
    || Reflect.get(jwk, "kty") !== "OKP"
    || Reflect.get(jwk, "crv") !== "Ed25519"
    || typeof Reflect.get(jwk, "x") !== "string") {
    throw new Error("gateway_management_key_invalid");
  }
  return {
    version: 1,
    algorithm: "Ed25519",
    keyId: record.keyId,
    publicKeyJwk: {
      kty: "OKP",
      crv: "Ed25519",
      x: String(Reflect.get(jwk, "x")),
    },
  };
}
