import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { consumeBindingTokenFile, readBindingTokenFile } from "./bootstrap/binding-token";
import { loadGatewayConfig } from "./config";
import { readKubernetesMaintenance } from "./bootstrap/maintenance";
const execFileAsync = promisify(execFile);

import { parseKubernetesQuantity } from "./worker/runtime/quantity";
import { probeStorageSource } from "./storage/probe";
import { listCsiDrivers, selectCsiDriver } from "./storage/csi";
import { storageSourceId } from "./storage/sources";
import { parseCapacityInput } from "./storage/capacity";
import { createGatewayUpgradeService } from "./version/gateway-upgrade";

import { initializeGatewayRuntime, type GatewayHaGuardWiring } from "./bootstrap/runtime";
import { createLeaderCoordinator, type LeaderCoordinator } from "./ha/leader";
import { createRedisClient } from "./ha/redis-client";
import { createSqliteSharedVolumeState } from "./ha/sqlite-shared-volume";
import { openGatewayDatabase } from "./persistence/sqlite";
import { completionCheckForOutcome } from "./scheduler/completion";
import { handleGatewayHttpRequest } from "./http/gateway-http";
import {
  createPlatformPublicKeyResolver,
  handleGatewayProxyHttpRequest,
  handleGatewayProxyUpgrade,
  type GatewayProxyHttpDependencies,
} from "./proxy/http";
import {
  matchManagementConsolePage,
  readGatewayIcon,
  renderManagementConsole,
  type ManagementPageId,
} from "./http/management-console";
import { loadManagementModelSitesView } from "./http/management-model-sites-view";
import { loadManagementCredentialsView } from "./http/management-credentials-view";
import { acceptsLogsJson, loadManagementLogsView } from "./settings/management-logs";
import { isHtmlNavigation, prefersManagementJson } from "./settings/management-content";
import { scanInstalledPacks } from "./packs/runtime";
import { installPackFromPlatform } from "./packs/installer";
import { installNpmTool, listInstalledTools } from "./toolchain/manager";
import { readEnvironmentConfig, writeEnvironmentConfig } from "./environment/config-store";
import { loadStorageConsoleView } from "./settings/management-storage";
import { loadInstallConsoleView } from "./settings/management-install";
import { toWebRequest } from "./http/node-request";
import { writeWebResponse } from "./http/node-response";
import { createConfiguredWorkerRuntime } from "./worker/runtime/factory";
import { startGatewayTunnel } from "./platform/tunnel";
import { handleCredentialRequest } from "./vault/http";
import { handleCapabilityRequest } from "./plugins/capability-http";
import { createSqliteManagementSessionStore } from "./settings/management-session";
import {
  createGatewayManagementRouteDependencies,
  handleGatewayManagementRoute,
  managementSessionForRequest,
} from "./settings/management-route";
import { readGatewayManagementSnapshot } from "./settings/management-snapshot";
import { createAttemptLedger } from "./scheduler/attempt-ledger";
import { executionReportScope, logRecordsFromReport } from "./logs/attempt-recorder";
import { deriveGatewayPersistenceId } from "./persistence/gateway-id";
import { createSqliteLaunchTicketStore } from "./settings/launch-ticket";

const config = loadGatewayConfig();
const workingTokenFile = join(config.dataDir, "binding-token");
const hasRegistration = await hasPersistedRegistration(config.dataDir);
const bindingToken = hasRegistration
  ? null
  : config.bindingTokenFile === workingTokenFile
    ? await readBindingTokenFile(config.bindingTokenFile)
    : await consumeBindingTokenFile({ source: config.bindingTokenFile, dataDir: config.dataDir });
const haRuntime = await startGatewayHa();
const smartTeam = config.smartTeam
  ? { ...config.smartTeam, apiKey: (await readFile(config.smartTeam.apiKeyFile, "utf8")).trim() }
  : null;
const runtime = await initializeGatewayRuntime({
  dataDir: config.dataDir,
  logsRoot: config.logsDir,
  logSpoolRoot: config.logsSpoolDir,
  installationId: config.installationId,
  companyId: config.companyRef,
  modelConfigFile: config.modelConfigFile,
  disableLegacyLoopExecution: config.disableLegacyLoopExecution,
  platform: {
    apiBaseUrl: config.apiBaseUrl,
    companyId: config.companyRef,
    haGroupId: config.haGroupRef,
    role: config.role,
    agentVersion: "0.1.7",
    imageDigest: config.imageDigest,
    endpoint: config.publicEndpoint ?? `http://127.0.0.1:${config.port}`,
    bindingToken: bindingToken ?? "",
    consumeBindingToken: async () => {
      // systemd retries startup if this fails; the platform token remains one-time.
      const { rm } = await import("node:fs/promises");
      await rm(workingTokenFile, { force: true });
    },
  },
  maintenance: () => readKubernetesMaintenance("/var/run/secrets/kubernetes.io/serviceaccount"),
  ha: haRuntime?.wiring ?? null,
  smartTeam,
  worker: config.workerRuntime
    ? {
        image: config.workerRuntime.image,
        dataRoot: config.workerRuntime.dataRoot,
        residentSlots: 3,
        elasticLimit: 2,
        runtime: createConfiguredWorkerRuntime(config.workerRuntime)!,
        gatewayEndpoint: config.workerRuntime.kind === "kubernetes"
          ? config.workerRuntime.gatewayEndpoint
          : config.workerRuntime.gatewayEndpoint,
      }
    : null,
});
const mountRegistry = runtime.mountRegistry;
const storageSources = runtime.storageSources;
const gatewayUpgrade = createGatewayUpgradeService({
  database: runtime.database,
  namespace: process.env.POD_NAMESPACE?.trim() || "humanthread-gateway",
  deployment: process.env.HUMANTHREAD_GATEWAY_DEPLOYMENT?.trim() || "humanthread-local-gateway",
  container: "gateway",
});
const scope = {
  companyId: config.companyRef,
  haGroupId: config.haGroupRef,
  nodeId: runtime.database.getMeta("platform.nodeId") ?? runtime.database.getIdentity()?.nodeId ?? "",
};
if (!/^[a-f0-9]{32}$/u.test(scope.haGroupId) || !/^[a-f0-9]{32}$/u.test(scope.nodeId)) {
  throw new Error("Gateway management identity is invalid");
}
startGatewayTunnel({
  database: runtime.database,
  apiBaseUrl: config.apiBaseUrl,
  gatewayId: scope.nodeId,
  privateKey: runtime.gatewayPrivateKey,
  localBaseUrl: `http://127.0.0.1:${config.port}`,
  ...(runtime.platformFetch ? { fetch: runtime.platformFetch } : {}),
});

/**
 * 日志目录里的公司摘要：与清理索引/目录约定一致，用公司引用的 MD5。
 * 这里只用现成的派生函数，不新造规则。
 */
const logCompanyDigest = deriveGatewayPersistenceId("company-digest", config.companyRef);

const managementDependencies = createGatewayManagementRouteDependencies({
  database: runtime.database,
  settings: runtime.settings,
  ticketStore: createSqliteLaunchTicketStore(runtime.database),
  sessionStore: createSqliteManagementSessionStore(runtime.database),
  scope,
  gatewayPublicKey: runtime.gatewayPublicKey,
  gatewayPrivateKey: runtime.gatewayPrivateKey,
  apiBaseUrl: config.apiBaseUrl,
  fallbackWorkerRuntime: config.workerRuntime ?? null,
  now: () => new Date(),
  fetch: runtime.platformFetch ?? fetch,
  modelSites: runtime.modelSites,
  vault: runtime.vault,
  projectBindings: runtime.projectBindings,
  credentialMasterKey: runtime.credentialMasterKey,
  onModelSiteChanged: (change) => runtime.handleModelSiteChanged(change),
  onCredentialChanged: () => runtime.reportInventory().then(() => undefined),
  logs: runtime.logs,
});

const proxyDependencies: GatewayProxyHttpDependencies = {
  scope,
  resolvePlatformPublicKey: createPlatformPublicKeyResolver({
    database: runtime.database,
    apiBaseUrl: config.apiBaseUrl,
    fetch: runtime.platformFetch,
  }),
  gatewayPublicKey: runtime.gatewayPublicKey,
  gatewayPrivateKey: runtime.gatewayPrivateKey,
  ticketStore: managementDependencies.ticketStore,
  sessionStore: managementDependencies.sessionStore,
  upstream: {
    baseUrl: `http://127.0.0.1:${config.port}`,
  },
  now: () => new Date(),
  role: config.role,
};

interface GatewayHaRuntime {
  wiring: GatewayHaGuardWiring;
  coordinator: LeaderCoordinator;
  close(): Promise<void>;
}

/**
 * HA 接线（设计文档 §U8）：只有同时配置共享状态卷路径与 Redis URL 时才启用；
 * 否则返回 null，网关保持单机行为。Redis 密码只从部署 Secret 注入的环境变量读取。
 */
async function startGatewayHa(): Promise<GatewayHaRuntime | null> {
  const sharedStatePath = process.env.HUMANTHREAD_GATEWAY_HA_SHARED_STATE_PATH?.trim();
  const redisUrl = process.env.HUMANTHREAD_GATEWAY_HA_REDIS_URL?.trim();
  if (!sharedStatePath && !redisUrl) return null;
  if (!sharedStatePath || !redisUrl) {
    throw new Error("Gateway HA requires both HUMANTHREAD_GATEWAY_HA_SHARED_STATE_PATH and HUMANTHREAD_GATEWAY_HA_REDIS_URL");
  }
  const nodeId = await readGatewayNodeId(config.dataDir);
  if (!nodeId) throw new Error("Gateway HA requires a persisted gateway node identity");
  const redisPassword = process.env.HUMANTHREAD_GATEWAY_HA_REDIS_PASSWORD;
  const sharedState = createSqliteSharedVolumeState({ path: sharedStatePath });
  const redis = createRedisClient({
    url: redisUrl,
    ...(redisPassword ? { password: redisPassword } : {}),
    db: readPositiveInteger("HUMANTHREAD_GATEWAY_HA_REDIS_DB", 0, 0, 15),
  });
  const coordinator = createLeaderCoordinator({
    groupId: config.haGroupRef,
    nodeId,
    redis,
    sharedState,
    confirmWindowMs: readPositiveInteger("HUMANTHREAD_GATEWAY_HA_CONFIRM_WINDOW_MS", 30_000, 1_000, 300_000),
    leaseTtlMs: readPositiveInteger("HUMANTHREAD_GATEWAY_HA_LEASE_TTL_MS", 15_000, 1_000, 120_000),
  });
  const leaderHint = config.publicEndpoint ?? null;
  if (config.role === "leader") {
    await coordinator.acquire({ endpointHint: leaderHint });
  } else {
    await coordinator.rejoinAsStandby();
  }

  const renewMs = readPositiveInteger("HUMANTHREAD_GATEWAY_HA_RENEW_MS", 5_000, 1_000, 60_000);
  let ticking = false;
  const tick = async (): Promise<void> => {
    if (ticking) return;
    ticking = true;
    try {
      const current = coordinator.current();
      if (current.role === "leader") {
        await coordinator.renew();
      } else {
        // 备节点只在确认窗口结束且旧主租约过期后接管；失败保持 standby。
        await coordinator.takeOver({ endpointHint: leaderHint });
      }
    } catch {
      // 确认窗口未结束、旧主租约仍有效或 Redis 不可用：保持 standby，不产生新主。
    } finally {
      ticking = false;
    }
  };
  const timer = setInterval(() => {
    void tick();
  }, renewMs);
  timer.unref();

  return {
    wiring: {
      guard: coordinator.guard,
      groupId: config.haGroupRef,
      currentEpoch: () => coordinator.current().epoch,
    },
    coordinator,
    async close() {
      clearInterval(timer);
      await coordinator.stepDown().catch(() => undefined);
      await redis.close().catch(() => undefined);
      sharedState.close();
    },
  };
}

async function readGatewayNodeId(dataDir: string): Promise<string | null> {
  const database = await openGatewayDatabase({
    path: `${dataDir}/gateway.db`,
    mode: "single",
    dataDir,
  });
  try {
    return database.getMeta("platform.nodeId") ?? database.getIdentity()?.nodeId ?? null;
  } finally {
    database.close();
  }
}

function readPositiveInteger(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`Gateway HA environment variable is invalid: ${name}`);
  }
  return value;
}

async function hasPersistedRegistration(dataDir: string): Promise<boolean> {
  const database = await openGatewayDatabase({
    path: `${dataDir}/gateway.db`,
    mode: "single",
    dataDir,
  });
  try {
    return Boolean(database.getMeta("platform.nodeId"));
  } finally {
    database.close();
  }
}

const server = createServer(async (request, response) => {
  try {
    await route(request, response, runtime);
  } catch {
    send(response, 500, { ok: false, error: "gateway_request_failed" });
  }
});

server.on("upgrade", (request, socket, head) => {
  if (urlPathOf(request).startsWith("/gateway/")) {
    handleGatewayProxyUpgrade(request, socket, head, proxyDependencies);
    return;
  }
  socket.destroy();
});

server.listen(config.port, config.host, () => {
  process.stdout.write(`local_gateway_listening host=${config.host} port=${config.port}\n`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    server.close(() => {
      void (async () => {
        await haRuntime?.close().catch(() => undefined);
        runtime.close();
        process.exit(0);
      })();
    });
  });
}

async function route(
  request: IncomingMessage,
  response: ServerResponse,
  gateway: Awaited<ReturnType<typeof initializeGatewayRuntime>>,
): Promise<void> {
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
  if (request.method === "GET" && url.pathname === "/health") {
    send(response, 200, { ok: true, service: "humanthread-local-gateway" });
    return;
  }
  if (url.pathname === "/gateway/health" || url.pathname.startsWith("/gateway/")) {
    await handleGatewayProxyHttpRequest(request, response, proxyDependencies);
    return;
  }
  if (request.method === "GET" && url.pathname === "/gateway-icon.svg") {
    const icon = readGatewayIcon();
    response.writeHead(200, {
      "content-type": "image/svg+xml; charset=utf-8",
      "content-length": String(icon.byteLength),
      "cache-control": "public, max-age=86400",
      "x-content-type-options": "nosniff",
    });
    response.end(icon);
    return;
  }
  if (request.method === "GET" && url.pathname === "/") {
    await sendManagementConsolePage(request, response, url, gateway, "overview");
    return;
  }
  if (request.method === "GET" && url.pathname === "/management/logs"
    && acceptsLogsJson(request.headers.accept ?? null, url.searchParams.get("format"))) {
    const webRequest = await toWebRequest(request);
    const webResponse = await handleGatewayManagementRoute(webRequest, managementDependencies);
    await writeWebResponse(response, webResponse);
    return;
  }
  if (request.method === "GET") {
    const consolePage = matchManagementConsolePage(url.pathname, request.headers.accept);
    if (consolePage) {
      await sendManagementConsolePage(request, response, url, gateway, consolePage);
      return;
    }
  }
  const managementResourcePath = url.pathname === "/management/model-sites"
    || url.pathname.startsWith("/management/model-sites/")
    || url.pathname === "/management/credentials"
    || url.pathname.startsWith("/management/credentials/");
  const acceptsHtml = isHtmlNavigation(request.headers.accept ?? null);
  const managementApiRequest = request.method !== "GET"
    || prefersManagementJson({
      accept: request.headers.accept ?? null,
      format: url.searchParams.get("format"),
    })
    // 浏览器导航才渲染页面；curl/默认 */* 视为数据客户端，未登录时返回 401 而不是 404。
    || (managementResourcePath && !acceptsHtml);
  if (request.method === "POST" && url.pathname === "/management/session"
    || url.pathname === "/management/settings"
    || url.pathname === "/management/worker-image"
    || (managementResourcePath && managementApiRequest)) {
    const webRequest = await toWebRequest(request);
    const webResponse = await handleGatewayManagementRoute(webRequest, managementDependencies);
    await writeWebResponse(response, webResponse);
    return;
  }
  if (request.method === "POST" && url.pathname === "/management/environments") {
    const webRequest = await toWebRequest(request);
    const session = await managementSessionForRequest(webRequest, managementDependencies);
    if (!session) {
      send(response, 401, { ok: false, errorCode: "management_authentication_required" });
      return;
    }
    const body = await webRequest.json().catch(() => null);
    const dataRoot = (config.workerRuntime?.dataRoot ?? "/data").replace(/\/$/u, "");
    try {
      const saved = await writeEnvironmentConfig(`${dataRoot}/env`, body);
      send(response, 200, { ok: true, result: saved });
    } catch (error) {
      send(response, 400, {
        ok: false,
        errorCode: error instanceof Error ? error.message : "environment_config_invalid",
      });
    }
    return;
  }
  if (request.method === "POST" && url.pathname === "/management/toolchains") {
    const webRequest = await toWebRequest(request);
    const session = await managementSessionForRequest(webRequest, managementDependencies);
    if (!session) {
      send(response, 401, { ok: false, errorCode: "management_authentication_required" });
      return;
    }
    const body = await webRequest.json().catch(() => null) as { name?: unknown; version?: unknown } | null;
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    const version = typeof body?.version === "string" ? body.version.trim() : "";
    const dataRoot = (config.workerRuntime?.dataRoot ?? "/data").replace(/\/$/u, "");
    try {
      const tool = await installNpmTool({
        name,
        version,
        root: `${dataRoot}/toolchains`,
        registry: process.env.HUMANTHREAD_GATEWAY_NPM_REGISTRY?.trim()
          || "http://internal.example.com:8081/repository/npm-public/",
      });
      send(response, 200, { ok: true, result: tool });
    } catch (error) {
      const code = error instanceof Error ? error.message : "toolchain_install_failed";
      send(response, 400, { ok: false, errorCode: code });
    }
    return;
  }
  if (request.method === "POST" && url.pathname === "/management/gateway-upgrade") {
    const webRequest = await toWebRequest(request);
    const session = await managementSessionForRequest(webRequest, managementDependencies);
    if (!session) {
      send(response, 401, { ok: false, errorCode: "management_authentication_required" });
      return;
    }
    const body = await webRequest.json().catch(() => null) as Record<string, unknown> | null;
    try {
      const result = body?.action === "rollback"
        ? await gatewayUpgrade.rollback({ actorUserId: session.userId })
        : await gatewayUpgrade.upgrade({
            targetImage: typeof body?.targetImage === "string" ? body.targetImage.trim() : "",
            actorUserId: session.userId,
          });
      send(response, 200, { ok: true, result });
    } catch (error) {
      send(response, 400, {
        ok: false,
        errorCode: error && typeof error === "object" && "code" in error ? String(error.code) : "gateway_upgrade_failed",
        error: error instanceof Error ? error.message : "网关升级失败",
      });
    }
    return;
  }
  if (request.method === "POST" && url.pathname === "/management/plugins") {
    const webRequest = await toWebRequest(request);
    const session = await managementSessionForRequest(webRequest, managementDependencies);
    if (!session) {
      send(response, 401, { ok: false, errorCode: "management_authentication_required" });
      return;
    }
    const body = await webRequest.json().catch(() => null) as Record<string, unknown> | null;
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    const version = typeof body?.version === "string" ? body.version.trim() : "";
    const registry = typeof body?.registry === "string" ? body.registry.trim() : "";
    const dataRoot = (config.workerRuntime?.dataRoot ?? "/data").replace(/\/$/u, "");
    try {
      const installed = await installNpmTool({
        name,
        version,
        root: `${dataRoot}/plugins`,
        registry,
      });
      send(response, 201, { ok: true, result: installed });
    } catch (error) {
      send(response, 400, {
        ok: false,
        errorCode: error instanceof Error ? error.message : "plugin_install_failed",
      });
    }
    return;
  }
  if (request.method === "POST" && url.pathname === "/management/storage-sources") {
    const webRequest = await toWebRequest(request);
    const session = await managementSessionForRequest(webRequest, managementDependencies);
    if (!session) {
      send(response, 401, { ok: false, errorCode: "management_authentication_required" });
      return;
    }
    const body = await webRequest.json().catch(() => null) as Record<string, unknown> | null;
    if (!storageSources) {
      send(response, 503, { ok: false, errorCode: "storage_source_store_unavailable" });
      return;
    }
    try {
      if (body?.action === "delete") {
        const sourceId = typeof body.sourceId === "string" ? body.sourceId.trim() : "";
        if (!/^[a-f0-9]{32}$/u.test(sourceId)) {
          send(response, 400, { ok: false, errorCode: "storage_source_id_invalid" });
          return;
        }
        storageSources.remove(sourceId);
        send(response, 200, { ok: true });
        return;
      }
      const rawOptions = body?.options && typeof body.options === "object"
        ? Object.fromEntries(Object.entries(body.options as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
        : {};
      const kind = typeof body?.kind === "string" ? body.kind : "pvc";
      const endpoint = typeof body?.endpoint === "string" ? body.endpoint.trim() : String(rawOptions.url ?? rawOptions.endpoint ?? "");
      if (kind === "webdav" && (!rawOptions.username || !rawOptions.password)) {
        send(response, 400, { ok: false, errorCode: "storage_source_credentials_required", error: "WebDAV 需要用户名和密码" });
        return;
      }
      if (kind === "minio-csi" && (!rawOptions.accessKey || !rawOptions.secretKey)) {
        send(response, 400, { ok: false, errorCode: "storage_source_credentials_required", error: "MinIO 需要 Access Key 和 Secret Key" });
        return;
      }
      const sourceName = typeof body?.name === "string" ? body.name.trim() : "";
      const sourceId = storageSourceId({ companyId: config.companyRef, haGroupId: config.haGroupRef }, sourceName);
      const runtimeSettings = gateway.settings.read({ fallback: managementFallback() }).workerRuntime;
      const namespace = runtimeSettings?.kind === "kubernetes" ? runtimeSettings.namespace : "";
      const secretName = kind === "webdav" || kind === "minio-csi" ? `humanthread-storage-${sourceId}` : "";
      if (kind === "minio-csi") {
        const driver = selectCsiDriver(await listCsiDrivers(), kind);
        if (!driver) {
          send(response, 400, {
            ok: false,
            errorCode: "storage_source_csi_plugin_missing",
            error: "插件市场未安装匹配的 CSI 存储驱动，请先安装插件",
          });
          return;
        }
        rawOptions.csiDriver = driver;
        rawOptions.volumeHandle = rawOptions.volumeHandle?.trim() || `${kind}-${sourceName}`;
      }
      const safeOptions = { ...rawOptions };
      delete safeOptions.username;
      delete safeOptions.password;
      delete safeOptions.accessKey;
      delete safeOptions.secretKey;
      if (secretName) safeOptions.secretName = secretName;
      const probe = await probeStorageSource({
        kind: kind as "pvc" | "nfs" | "webdav" | "minio-csi",
        options: rawOptions,
      });
      if (!probe.ok && body?.action !== "test") {
        send(response, 400, {
          ok: false,
          errorCode: "storage_source_probe_failed",
          error: `连接校验未通过：${probe.detail}`,
          probe,
        });
        return;
      }
      if (body?.action === "test") {
        send(response, probe.ok ? 200 : 400, { ok: probe.ok, probe });
        return;
      }
      if (secretName) {
        if (!namespace) {
          send(response, 503, { ok: false, errorCode: "worker_runtime_namespace_missing" });
          return;
        }
        const data = kind === "webdav"
          ? { username: String(rawOptions.username), password: String(rawOptions.password) }
          : { accessKey: String(rawOptions.accessKey), secretKey: String(rawOptions.secretKey) };
        try {
          await applyStorageSecret({ namespace, secretName, data });
        } catch {
          send(response, 400, { ok: false, errorCode: "storage_source_secret_failed", error: "凭据写入 Kubernetes Secret 失败" });
          return;
        }
      }
      try {
        const created = storageSources.create({
          name: sourceName,
          kind,
          endpoint,
          options: safeOptions,
        });
        send(response, 201, { ok: true, result: created });
      } catch (error) {
        if (secretName && namespace) {
          await execFileAsync("kubectl", ["delete", "secret", secretName, "-n", namespace, "--ignore-not-found"], { timeout: 15_000 }).catch(() => undefined);
        }
        throw error;
      }
    } catch (error) {
      send(response, 400, {
        ok: false,
        errorCode: error && typeof error === "object" && "code" in error ? String(error.code) : "storage_source_create_failed",
        error: error instanceof Error ? error.message : "存储源保存失败",
      });
    }
    return;
  }
  if (request.method === "POST" && url.pathname === "/management/mounts") {
    const webRequest = await toWebRequest(request);
    const session = await managementSessionForRequest(webRequest, managementDependencies);
    if (!session) {
      send(response, 401, { ok: false, errorCode: "management_authentication_required" });
      return;
    }
    const body = await webRequest.json().catch(() => null) as Record<string, unknown> | null;
    try {
      if (!mountRegistry) throw Object.assign(new Error("项目挂载登记簿未配置"), { code: "mount_registry_unavailable" });
      const projectSlug = typeof body?.projectSlug === "string" ? body.projectSlug.trim() : "";
      const mountName = typeof body?.mountName === "string" && body.mountName.trim() ? body.mountName.trim() : "main";
      if (body?.action === "probe") {
        const existing = mountRegistry.get({ projectSlug, mountName });
        if (!existing) {
          send(response, 404, { ok: false, errorCode: "mount_not_found" });
          return;
        }
        if (existing.backend !== "pvc" || !existing.source) {
          const updated = mountRegistry.update({
            projectSlug,
            mountName,
            patch: { health: { status: "unavailable", reason: "backend_probe_not_configured", checkedAt: new Date().toISOString() } },
          });
          send(response, 200, { ok: true, result: updated });
          return;
        }
        const runtimeSettings = gateway.settings.read({ fallback: managementFallback() }).workerRuntime;
        const namespace = runtimeSettings?.kind === "kubernetes" ? runtimeSettings.namespace : "";
        if (!namespace) {
          send(response, 400, { ok: false, errorCode: "worker_runtime_namespace_missing" });
          return;
        }
        try {
          const { stdout } = await execFileAsync("kubectl", ["get", "pvc", existing.source, "-n", namespace, "-o", "json"], { timeout: 15_000 });
          const pvc = JSON.parse(stdout) as { status?: { phase?: string; capacity?: { storage?: string } } };
          const phase = pvc.status?.phase ?? "Unknown";
          const capacityBytes = parseKubernetesQuantity(pvc.status?.capacity?.storage);
          const updated = mountRegistry.update({
            projectSlug,
            mountName,
            patch: {
              ...(capacityBytes === undefined ? {} : { capacityBytes }),
              health: {
                status: phase === "Bound" ? "healthy" : "unavailable",
                reason: phase === "Bound" ? null : `pvc_${phase.toLowerCase()}`,
                checkedAt: new Date().toISOString(),
              },
            },
          });
          send(response, 200, { ok: true, result: updated });
        } catch {
          const updated = mountRegistry.update({
            projectSlug,
            mountName,
            patch: { health: { status: "unavailable", reason: "pvc_probe_failed", checkedAt: new Date().toISOString() } },
          });
          send(response, 200, { ok: true, result: updated });
        }
        return;
      }
      if (body?.action === "delete") {
        await mountRegistry.remove({ projectSlug, mountName });
        send(response, 200, { ok: true });
        return;
      }
      if (body?.action === "update") {
        const updated = mountRegistry.update({
          projectSlug,
          mountName,
          patch: { writable: body.writable === true },
        });
        send(response, 200, { ok: true, result: updated });
        return;
      }
      const storageSourceId = typeof body?.storageSourceId === "string" ? body.storageSourceId.trim() : "";
      const selectedSource = storageSourceId && storageSources ? storageSources.get(storageSourceId) : null;
      if (storageSourceId && !selectedSource) {
        send(response, 400, { ok: false, errorCode: "storage_source_not_found", error: "选择的存储源不存在" });
        return;
      }
      const created = mountRegistry.create({
        projectSlug,
        mountName,
        backend: selectedSource?.kind ?? (typeof body?.backend === "string" ? body.backend : "pvc"),
        writable: body?.writable === false ? false : true,
        ...(storageSourceId ? { storageSourceId } : {}),
        ...(selectedSource ? { source: selectedSource.endpoint } : typeof body?.source === "string" && body.source.trim() ? { source: body.source.trim() } : {}),
        ...(() => {
          const capacityBytes = parseCapacityInput(body?.capacityBytes);
          return capacityBytes === undefined ? {} : { capacityBytes };
        })(),
      });
      send(response, 201, { ok: true, result: created });
    } catch (error) {
      send(response, 400, {
        ok: false,
        errorCode: error && typeof error === "object" && "code" in error ? String(error.code) : "mount_create_failed",
        error: error instanceof Error ? error.message : "项目挂载登记失败",
      });
    }
    return;
  }
  if (request.method === "POST" && url.pathname === "/management/packs") {
    const webRequest = await toWebRequest(request);
    const session = await managementSessionForRequest(webRequest, managementDependencies);
    if (!session) {
      send(response, 401, { ok: false, errorCode: "management_authentication_required" });
      return;
    }
    const body = await webRequest.json().catch(() => null) as { packageVersionId?: unknown } | null;
    const packageVersionId = typeof body?.packageVersionId === "string" ? body.packageVersionId.trim() : "";
    if (!/^[a-f0-9]{32}$/u.test(packageVersionId)) {
      send(response, 400, { ok: false, errorCode: "pack_install_package_version_invalid" });
      return;
    }
    const gatewayId = gateway.database.getMeta("platform.nodeId");
    if (!gatewayId) {
      send(response, 503, { ok: false, errorCode: "gateway_registration_unavailable" });
      return;
    }
    const packsRoot = `${(config.workerRuntime?.dataRoot ?? "/data").replace(/\/$/u, "")}/packs`;
    try {
      const installed = await installPackFromPlatform({
        database: gateway.database,
        gatewayId,
        privateKey: gateway.gatewayPrivateKey,
        apiBaseUrl: config.apiBaseUrl,
        companyId: config.companyRef,
        packageVersionId,
        packsRoot,
        fetch: gateway.platformFetch,
      });
      send(response, 200, { ok: true, result: installed });
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
        ? error.code
        : error instanceof Error ? error.message : "pack_install_failed";
      send(response, 400, { ok: false, errorCode: code });
    }
    return;
  }
  if (request.method === "POST" && url.pathname === "/management/restart") {
    const webRequest = await toWebRequest(request);
    const session = await managementSessionForRequest(webRequest, managementDependencies);
    if (!session) {
      send(response, 401, { ok: false, errorCode: "management_authentication_required" });
      return;
    }
    const namespace = process.env.POD_NAMESPACE?.trim() || "humanthread-gateway";
    const deployment = process.env.HUMANTHREAD_GATEWAY_DEPLOYMENT?.trim() || "humanthread-local-gateway";
    try {
      await execFileAsync("kubectl", ["-n", namespace, "rollout", "restart", `deployment/${deployment}`], { timeout: 15_000 });
      send(response, 200, { ok: true });
    } catch {
      send(response, 503, { ok: false, errorCode: "gateway_restart_unavailable" });
    }
    return;
  }
  if (request.method === "GET" && url.pathname === "/ready") {
    const report = await gateway.readiness();
    send(response, report.status === "ready" ? 200 : 503, report);
    return;
  }
  // Worker 控制面也走同一 HTTP 端口；只挂 /v1 会让 /worker/claim 落入 404。
  if (url.pathname.startsWith("/v1/") || url.pathname.startsWith("/worker/")) {
    try {
      const webRequest = await toWebRequest(request);
      if (request.method === "POST" && url.pathname === "/v1/credentials/request") {
        const webResponse = await handleCredentialRequest(webRequest, {
          authenticateWorker: (authorization) => gateway.workerSessions.authenticate(authorization),
          requestCredentialGrant: (input) => gateway.credentials.request(input),
        });
        await writeWebResponse(response, webResponse);
        return;
      }
      if (request.method === "POST" && url.pathname === "/v1/plugins/capabilities") {
        const webResponse = await handleCapabilityRequest(webRequest, {
          authenticateWorker: (authorization) => gateway.workerSessions.authenticate(authorization),
          resolvePluginScope: (worker) => gateway.resolvePluginScope(worker),
          getCredential: async ({ worker, credential }) => {
            const assignment = await gateway.credentials.readAssignment(worker.workerSessionId);
            const purpose = assignment?.pluginCredentialScopes?.find((scope) => scope.name === credential)?.purpose;
            if (!assignment || !purpose) return null;
            const stored = await gateway.vault.readLatest({
              projectId: assignment.projectId,
              name: credential,
            });
            return stored ? {
              value: stored.value,
              version: stored.version,
              purpose: stored.purpose,
            } : null;
          },
          auditBroker: async ({ worker, credential, version }) => {
            const assignment = await gateway.credentials.readAssignment(worker.workerSessionId);
            const purpose = assignment?.pluginCredentialScopes?.find((scope) => scope.name === credential)?.purpose;
            if (!assignment || !purpose) throw new Error("credential_audit_failed");
            await gateway.credentials.recordBrokerage({
              workerSessionId: assignment.workerSessionId,
              taskId: assignment.taskId,
              projectId: assignment.projectId,
              name: credential,
              purpose,
              version,
            });
          },
          broker: {
            grantedCredentials: [],
            invoke: async () => {
              throw new Error("executor_not_configured");
            },
          },
        });
        await writeWebResponse(response, webResponse);
        return;
      }
      const webResponse = await handleGatewayHttpRequest(webRequest, {
        modelRelay: gateway.modelRelay,
        models: gateway.modelAliases,
        ...(gateway.workerSupervisor
          ? {
              worker: {
                supervisor: gateway.workerSupervisor,
                resolveExecutionAssignment: (session) => gateway.resolveExecutionAssignment({
                  taskId: session.taskId,
                  slotId: session.slotId,
                }),
                issueExecutionModelKey: (input) => gateway.issueExecutionModelKey(input),
                modelEntry: `http://127.0.0.1:${config.port}/v1`,
                reports: gateway.reports,
                /**
                 * 报告已落库后顺手写成 worker.jsonl：日志中心与清理预演都读这份数据。
                 * 这里不 await 失败重试，落盘器内部已把异常降级为 spool 或静默返回。
                 */
                onReportStored: ({ taskId, slotId, report }) => {
                  void gateway.logAttemptRecorder.record({
                    scope: executionReportScope({
                      taskId,
                      slotId,
                      report,
                      companyDigest: logCompanyDigest,
                    }),
                    records: logRecordsFromReport(report),
                    state: report.kind === "result"
                      ? (report.result.outcome === "success" ? "completed" : "failed")
                      : "running",
                  }).catch(() => undefined);
                },
                verifyRuntimeVersion: async (input) => {
                  const result = gateway.workerImageVerifier.verify(input);
                  if (!result.ok) {
                    throw Object.assign(new Error(result.code ?? "worker_runtime_image_drift"), {
                      code: result.code ?? "worker_runtime_image_drift",
                    });
                  }
                },
                completeTask: async ({ taskId, fencingEpoch, outcome }) => {
                  try {
                    await gateway.scheduler.complete(taskId, completionCheckForOutcome(outcome));
                  } catch (error) {
                    if (error && typeof error === "object" && "code" in error
                      && error.code === "task_not_found") {
                      await gateway.workerSupervisor?.releaseTask({
                        taskId,
                        fencingEpoch,
                        reason: `worker_completed:${outcome}`,
                      });
                      return;
                    }
                    throw error;
                  }
                },
                resolveSession: async (token) => {
                  const session = await gateway.workerSessions.authenticate(`Bearer ${token}`);
                  if (!session) return null;
                  const task = gateway.database.queryOne(
                    "SELECT fencing_epoch FROM gateway_worker_tasks WHERE task_id = ? AND slot_id = ?",
                    session.taskId,
                    session.slotId,
                  );
                  const fencingEpoch = Number(task?.fencing_epoch ?? 0);
                  return fencingEpoch > 0 ? { ...session, fencingEpoch } : null;
                },
                // 引导令牌换短期会话：引导令牌长期稳定且不落 K8s Secret，
                // 会话短期可续，避免集群凭证无限增长。
                exchangeSession: async (bootstrapToken) => {
                  const slotId = gateway.workerBootstrapSlots?.resolve(bootstrapToken);
                  if (!slotId) return null;
                  const issued = await gateway.issueSlotSession(slotId);
                  return issued ?? null;
                },
                renewSession: async (token) => gateway.workerSessions.renew(token),
              },
            }
          : {}),
      });
      await writeWebResponse(response, webResponse);
    } catch (error) {
      if (isRequestTooLarge(error)) {
        send(response, 413, { ok: false, error: "gateway_request_too_large" });
        return;
      }
      throw error;
    }
    return;
  }
  send(response, 404, { ok: false, error: "not_found" });
}

async function applyStorageSecret(input: {
  namespace: string;
  secretName: string;
  data: Record<string, string>;
}): Promise<void> {
  const lines = Object.entries(input.data)
    .map(([key, value]) => `  ${key}: ${JSON.stringify(value)}`)
    .join("\n");
  const manifest = `apiVersion: v1
kind: Secret
metadata:
  name: ${input.secretName}
  namespace: ${input.namespace}
type: Opaque
stringData:
${lines}
`;
  await new Promise<void>((resolve, reject) => {
    const child = execFile("kubectl", ["apply", "-n", input.namespace, "-f", "-", "--server-side"], { timeout: 15_000 }, (error) => {
      if (error) reject(error); else resolve();
    });
    child.stdin?.end(manifest);
  });
}

function urlPathOf(request: IncomingMessage): string {
  try {
    return new URL(request.url ?? "/", "http://localhost").pathname;
  } catch {
    return "/";
  }
}

async function sendManagementConsolePage(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  gateway: Awaited<ReturnType<typeof initializeGatewayRuntime>>,
  page: ManagementPageId,
): Promise<void> {
  let authenticated = false;
  try {
    const webRequest = await toWebRequest(request);
    authenticated = Boolean(await managementSessionForRequest(webRequest, managementDependencies));
  } catch {
    authenticated = false;
  }
  const readiness = authenticated ? await gateway.readiness() : undefined;
  const snapshot = authenticated ? readGatewayManagementSnapshot(gateway.database) : undefined;
  const gatewayVersion = authenticated && page === "versions"
    ? {
        current: await gatewayUpgrade.current().catch(() => ({ image: "读取失败", version: "unknown", commit: null })),
        history: gatewayUpgrade.history(10),
      }
    : undefined;
  const boundProject = authenticated
    ? gateway.database.queryOne("SELECT project_name FROM gateway_project_bindings WHERE status = 'active' ORDER BY project_name LIMIT 1")
    : null;
  const mountProjectSlug = authenticated
    ? (url.searchParams.get("project") ?? (typeof boundProject?.project_name === "string" ? boundProject.project_name : ""))
    : "";
  const storageSourceList = authenticated && storageSources ? storageSources.list() : undefined;
  const npmPlugins = authenticated && page === "packages"
    ? await (async () => {
        const dataRoot = (config.workerRuntime?.dataRoot ?? "/data").replace(/\/$/u, "");
        try { return await listInstalledTools(`${dataRoot}/plugins`); } catch { return []; }
      })()
    : undefined;
  const mounts = authenticated && page === "mounts" && mountProjectSlug
    ? (() => {
        try {
          return mountRegistry?.list({ projectSlug: mountProjectSlug }) ?? [];
        } catch {
          return [];
        }
      })()
    : undefined;
  /**
   * 执行队列：读取网关自己的尝试账本。读取失败（表缺失、DB 忙）显式降级为
   * `null`，页面据此显示错误态而不是假装“没有执行”。
   */
  const executions = authenticated && page === "executions"
    ? (() => {
        try {
          return createAttemptLedger(gateway.database).list(200);
        } catch {
          return null;
        }
      })()
    : undefined;
  const settings = authenticated ? gateway.settings.read({ fallback: managementFallback() }) : undefined;
  const audit = authenticated ? gateway.settings.audit(20) : undefined;
  const modelSites = authenticated && page === "model-sites"
    ? await loadManagementModelSitesView({
        projectBindings: gateway.projectBindings,
        modelSites: gateway.modelSites,
        selectedProjectId: url.searchParams.get("projectId"),
        mayMutate: true,
      })
    : undefined;
  const credentials = authenticated && page === "credentials"
    ? await loadManagementCredentialsView({
        companyId: config.companyRef,
        projectBindings: gateway.projectBindings,
        vault: gateway.vault,
        selectedProjectId: url.searchParams.get("projectId"),
        mayMutate: true,
        masterKey: gateway.credentialMasterKey,
      })
    : undefined;
  /**
   * 清理策略与预演：日志页同页展示。读取失败降级为 `null`，
   * 页面显示错误态而不是“没有可清理内容”。
   */
  const logCleanup = authenticated && page === "logs"
    ? (() => {
        try {
          const runtimeView = gateway.logCleanup;
          const preview = runtimeView.preview();
          return {
            policy: runtimeView.policy(),
            withinWindow: preview.withinWindow,
            candidates: preview.plan.candidates.length,
            plannedBytes: preview.plan.plannedBytes,
            affectedTasks: preview.plan.affectedTasks,
            oldestAt: preview.plan.oldestAt,
            audit: runtimeView.audit(20),
          };
        } catch {
          return null;
        }
      })()
    : undefined;
  let logs: Awaited<ReturnType<typeof loadManagementLogsView>> | undefined;
  if (authenticated && page === "logs" && managementDependencies.logs) {
    try {
      logs = await loadManagementLogsView({ logs: managementDependencies.logs, url });
    } catch {
      logs = undefined;
    }
  }
  let storage: Awaited<ReturnType<typeof loadStorageConsoleView>> | undefined;
  if (authenticated && (page === "storage" || page === "overview")) {
    try {
      storage = await loadStorageConsoleView({
        dataDir: config.dataDir,
        logsDir: config.logsDir,
        // spool 目录用于 /logs 不可写时兜底；配置项未给则不启用。
        spoolDir: config.logsSpoolDir,
        journalMode: readJournalMode(gateway.database),
        sharedStatePath: process.env.HUMANTHREAD_GATEWAY_HA_SHARED_STATE_PATH?.trim() || null,
        redisUrlConfigured: Boolean(process.env.HUMANTHREAD_GATEWAY_HA_REDIS_URL?.trim()),
      });
    } catch {
      storage = undefined;
    }
  }
  let packs: Awaited<ReturnType<typeof scanInstalledPacks>>["packs"] | undefined;
  if (authenticated && page === "packages") {
    const dataRoot = config.workerRuntime?.dataRoot ?? "/data";
    packs = (await scanInstalledPacks(`${dataRoot.replace(/\/$/u, "")}/packs`)).packs;
  }
  let toolchains: Awaited<ReturnType<typeof listInstalledTools>> | undefined;
  if (authenticated && page === "packages") {
    const dataRoot = config.workerRuntime?.dataRoot ?? "/data";
    toolchains = await listInstalledTools(`${dataRoot.replace(/\/$/u, "")}/toolchains`);
  }
  let environmentConfig: Awaited<ReturnType<typeof readEnvironmentConfig>> | undefined;
  if (authenticated && (page === "environments" || page === "overview")) {
    const dataRoot = config.workerRuntime?.dataRoot ?? "/data";
    environmentConfig = await readEnvironmentConfig(`${dataRoot.replace(/\/$/u, "")}/env`);
  }
  // 安装引导已降级为总览区块，不再有独立页面。
  const install = authenticated && page === "overview"
    ? loadInstallConsoleView({
        dataDir: config.dataDir,
        logsDir: config.logsDir,
        workerRuntime: settings?.workerRuntime ?? config.workerRuntime,
        environment: process.env,
        readiness,
        mountCount: Number(gateway.database.queryOne("SELECT COUNT(*) AS count FROM gateway_project_mounts")?.count ?? 0),
        modelSiteCount: Number(gateway.database.queryOne("SELECT COUNT(*) AS count FROM gateway_model_sites")?.count ?? 0),
        envConfigKeys: Object.keys(environmentConfig ?? {}),
        residentSlots: settings?.concurrency.residentSlots ?? 0,
      })
    : undefined;
  response.writeHead(authenticated ? 200 : 401, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  });
  response.end(renderManagementConsole({
    page,
    companyRef: config.companyRef,
    haGroupRef: config.haGroupRef,
    role: config.role,
    publicEndpoint: config.publicEndpoint,
    authenticated,
    ...(readiness ? { readiness } : {}),
    ...(settings ? { settings } : {}),
    ...(executions === undefined ? {} : { executions }),
    ...(snapshot ? {
      queueSize: snapshot.queueSize,
      workerSlots: snapshot.workerSlots,
      ...(mounts ? { mounts, mountProjectSlug } : {}),
      ...(storageSourceList ? { storageSources: storageSourceList } : {}),
      ...(npmPlugins ? { npmPlugins } : {}),
      ...(gatewayVersion ? { gatewayVersion } : {}),
      storageSourceKind: url.searchParams.get("sourceKind") ?? "pvc",
      recentTasks: snapshot.recentTasks,
    } : {}),
    ...(audit ? { audit } : {}),
    ...(modelSites ? { modelSites } : {}),
    ...(credentials ? { credentials } : {}),
    ...(logs ? { logs } : {}),
    ...(logCleanup === undefined ? {} : { logCleanup }),
    ...(storage ? { storage } : {}),
    ...(install ? { install } : {}),
    ...(packs ? { packs } : {}),
    ...(toolchains ? { toolchains } : {}),
    ...(environmentConfig ? { environmentConfig } : {}),
    projectBindingSync: gateway.projectBindingSyncStatus(),
  }));
}

function readJournalMode(database: Awaited<ReturnType<typeof initializeGatewayRuntime>>["database"]): string | null {
  try {
    return String(database.pragma("journal_mode"));
  } catch {
    return null;
  }
}

function managementFallback() {
  return {
    workerRuntime: config.workerRuntime,
    modelAliases: runtime.modelAliases,
    residentSlots: 3,
    elasticLimit: 2,
  };
}

function isRequestTooLarge(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error
    && error.code === "gateway_request_too_large");
}

function send(response: ServerResponse, status: number, body: unknown): void {
  const payload = Buffer.from(JSON.stringify(body));
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(payload.byteLength),
    "cache-control": "no-store",
  });
  response.end(payload);
}
