import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { join } from "node:path";

import { ensureDeviceIdentity, publicKeyFingerprint } from "../identity/device-identity";
import { loadOrCreateMasterKey, openGatewayDatabase } from "../persistence/sqlite";
import { deriveGatewayPersistenceId } from "../persistence/gateway-id";
import { LOCAL_GATEWAY_AGENT_VERSION } from "./agent-version";
import { applyMaintenance, type MaintenanceInput } from "./maintenance";
import { runReadinessProbe, type ReadinessReport } from "./readiness";
import { initializeModelRelay } from "./model-relay";
import type { ModelRelay } from "../http/model-relay";
import {
  createSqliteTemporaryKeyStore,
  createTemporaryKeyRequestRegistry,
  issueTaskModelKey,
  modelScopeDigest,
  revokeTaskModelKeysForSite,
  revokeTaskModelKeysForTask,
} from "../model/temporary-key";
import {
  heartbeatGateway,
  readGatewayRegistrationMetadata,
  readLastSuccessfulHeartbeat,
  registerAndHeartbeatGateway,
  type RegisterAndHeartbeatGatewayInput,
  type GatewayInventorySnapshot,
} from "../platform/registration";
import { createExecutionPlatformReporter } from "../platform/execution-reporter";
import { flushExecutionReports } from "../platform/execution-report-flush";
import { createWorkerSupervisor, type WorkerSupervisor } from "../worker/supervisor";
import {
  createSqliteWorkerImageDriftStore,
  createWorkerRuntimeVersionVerifier,
  type WorkerRuntimeVersionVerifier,
} from "../version/worker-runtime-verification";
import { freezeWorkerImageSnapshot } from "../version/worker-image-contract";
import type { WorkerRuntimeBackend } from "../worker/runtime/types";
import type { GatewayWorkerSession } from "../worker/runtime/types";
import { createPosixDataStorage } from "../worker/storage";
import { createSqliteVaultStore, type VaultStore } from "../vault/store";
import { credentialScopeHmacFingerprint, type CredentialEncryptionKey } from "../vault/crypto";
import {
  createCredentialGrantService,
  createSqliteCredentialGrantStore,
  createSqliteWorkerSessionRegistry,
  saveTaskCredentialAssignment,
  revokeTaskCredentialAssignment,
  type KnownTaskCredentialIdentity,
  type TaskCredentialAssignment,
} from "../vault/grants";
import type { TrustedPluginScope } from "../plugins/capability-http";
import { createSqliteBudgetLedger } from "../model/budget-ledger";
import type { LeaderCriticalOperation, LeaderGuard } from "../ha/leader";
import { createTaskDispatcher, type DispatchTask } from "../scheduler/dispatcher";
import { createSqliteTaskStore } from "../scheduler/sqlite-store";
import { createSqliteDispatchQueue } from "../scheduler/sqlite-queue";
import {
  fetchPlatformExecutionAssignment,
  fetchPlatformTaskIntents,
  type PlatformExecutionAssignment,
} from "../scheduler/platform-intent-client";
import { queueEntryFromIntent } from "../scheduler/queue";
import {
  createGatewayExecutionAssignmentStore,
  type GatewayExecutionModelKeyInput,
  type StoredGatewayExecutionAssignment,
} from "../worker/execution-store";
import {
  createExecutionReportStore,
  type ExecutionReportStore,
} from "../worker/execution-report-store";
import { createSqliteGatewaySettingsStore, type GatewaySettingsStore } from "../settings/store";
import { createConfiguredWorkerRuntime } from "../worker/runtime/factory";
import { createFileMountLockStore, createMountLockManager } from "../mounts/lock";
import { createSqliteMountRegistry } from "../mounts/sqlite-registry";
import { createStorageSourceStore } from "../storage/sources";
import { resolveStorageVolume } from "../storage/volume";
import {
  createSqliteModelSiteStore,
  createUnconfiguredModelSiteStore,
  type ModelSiteStore,
} from "../model/site-store";
import {
  createSqliteProjectBindingStore,
  createUnconfiguredProjectBindingStore,
  type ProjectBindingStore,
} from "../model/project-bindings";
import { syncProjectBindings as syncSignedProjectBindings } from "../model/project-binding-sync";
import { readGatewayManagementSnapshot } from "../settings/management-snapshot";
import { createAttemptLedger } from "../scheduler/attempt-ledger";
import { createLogAttemptRecorder } from "../logs/attempt-recorder";
import { createLogCleanupRuntime } from "../logs/cleanup-runtime";
import { createLogCleanupScheduler } from "../logs/cleanup-scheduler";
import { createWorkerBootstrapSlots } from "./worker-bootstrap-slots";
import { createLogIndexStore, type LogIndexStore } from "../logs/index-store";
import { createLogReader, type LogReader } from "../logs/reader";
import {
  loadLogsConsoleView,
  type LogsConsoleQuery,
  type LogsConsoleSource,
  type ManagementLogsView,
} from "../logs/console-view";
import { pullGatewayMigrationPackages } from "../migration/platform-client";
import { createSmartTeamCliExecutor } from "../scheduler/smart-team-cli-executor";
import { createDeferredWorkerExecutor, pollSmartTeamAttempts } from "../scheduler/smart-team-attempt-poller";
import { createSmartTeamWorkerExecutorAdapter } from "../scheduler/smart-team-worker-executor";
import { buildExecutionPlanPrompt, buildLeadRoutingPrompt, parseExecutionPlan, parseLeadRoute, requestLeadRoutingCompletion } from "../scheduler/smart-team-lead-router";
import {
  smartTeamAttemptTaskId,
} from "../scheduler/smart-team-worker-bridge";
import {
  claimSmartTeamAttempt,
  listSmartTeamAttempts,
  reportSmartTeamAttempt,
} from "../scheduler/smart-team-attempt-client";

export interface GatewayPlatformConfig {
  apiBaseUrl: string;
  companyId: string;
  haGroupId: string;
  role: "leader" | "standby";
  endpoint: string;
  bindingToken: string;
  consumeBindingToken?: () => Promise<void>;
  heartbeatIntervalMs?: number;
  projectSyncIntervalMs?: number;
  intentPollIntervalMs?: number;
  migrationPollIntervalMs?: number;
  agentVersion?: string;
  imageDigest?: string;
  fetch?: typeof fetch;
}

export interface RuntimeVault extends VaultStore {
  put(input: Omit<Parameters<VaultStore["put"]>[0], "masterKey" | "companyId">): ReturnType<VaultStore["put"]>;
  readLatest(input: Omit<Parameters<VaultStore["readLatest"]>[0], "masterKey" | "companyId">): ReturnType<VaultStore["readLatest"]>;
  revoke(input: Omit<Parameters<VaultStore["revoke"]>[0], "companyId">): ReturnType<VaultStore["revoke"]>;
}

/**
 * HA 接线：由入口（`src/index.ts`）在存在共享卷/Redis 配置时构造。
 * 缺省为 null，网关保持单机行为。
 */
export interface GatewayHaGuardWiring {
  guard: LeaderGuard;
  groupId: string;
  /** 当前 leader epoch；standby 会返回观测到的高水位，由 guard 拒绝关键操作。 */
  currentEpoch(): number;
}

export interface InitializeGatewayRuntimeInput {
  dataDir: string;
  installationId: string;
  companyId: string;
  haGroupId?: string;
  modelConfigFile?: string | null;
  modelUpstreamFetch?: typeof fetch;
  /** 切换期安全阀：禁止领取和执行旧 Loop 任务。 */
  disableLegacyLoopExecution?: boolean;
  /** 历史日志共享存储根目录（设计约定 /logs）；只读索引，不在网关复制正文。 */
  logsRoot?: string;
  /** /logs 不可写时的落盘退路（设计约定 /data/logs-spool）；缺省不启用。 */
  logSpoolRoot?: string | null;
  platform?: GatewayPlatformConfig;
  registration?: (input: RegisterAndHeartbeatGatewayInput) => Promise<unknown>;
  maintenance: () => Promise<MaintenanceInput>;
  /** 有 HA 配置时注入 leader 校验；缺省保持单机行为。 */
  ha?: GatewayHaGuardWiring | null;
  worker?: {
    image?: string;
    dataRoot: string;
    residentSlots: number;
    elasticLimit: number;
    runtime: WorkerRuntimeBackend;
    gatewayEndpoint?: string;
  } | null;
  /** 智能团队执行器：网关内置 CLI，或真实 Kubernetes Worker。 */
  smartTeam?: {
    cliPath: string;
    model: string;
    baseUrl: string;
    apiKey: string;
    workspaceRoot: string;
    intervalMs: number;
    executor?: "gateway_cli" | "linux_worker";
    /** 单轮并行执行上限；CLI 模式一个尝试一个子进程，默认 2。 */
    maxConcurrentAttempts?: number;
  } | null;
}

export interface ProjectBindingSyncStatus {
  status: "not_configured" | "not_attempted" | "success" | "error";
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastErrorCode: string | null;
  projectCount: number;
}

export interface GatewayLogService {
  index: LogIndexStore;
  reader: LogReader;
  source: LogsConsoleSource;
  /** 控制台日志中心：增量扫描 → 树 → 按 offset 读一页 → nextOffset。 */
  loadView(query?: LogsConsoleQuery): Promise<ManagementLogsView>;
}

export interface GatewayRuntime {
  /** 引导令牌：槽位长期令牌，用于换取短期会话，不落 K8s Secret。 */
  workerBootstrapSlots: {
    ensure(slotId: string): string;
    revoke(slotId: string): void;
    resolve(token: string): string | null;
  };
  /** 用引导令牌解析出的槽位签发短期会话。 */
  issueSlotSession(slotId: string): Promise<{ token: string; expiresAt: string } | null>;
  database: Awaited<ReturnType<typeof openGatewayDatabase>>;
  vault: RuntimeVault;
  credentialMasterKey: CredentialEncryptionKey;
  credentials: ReturnType<typeof createCredentialGrantService>;
  workerSessions: ReturnType<typeof createSqliteWorkerSessionRegistry>;
  issueWorkerSession(input: {
    taskId: string;
    attemptId: string;
    projectId: string;
    slotId: string;
  }): Promise<{ token: string; expiresAt: string }>;
  startWorker(input: {
    taskId: string;
    fencingEpoch: number;
    gatewaySession: GatewayWorkerSession;
  }): Promise<void>;
  registerCredentialAssignment(assignment: TaskCredentialAssignment & KnownTaskCredentialIdentity): Promise<void>;
  registerExecutionAssignment(input: {
    taskId: string;
    slotId: string;
    assignment: unknown;
  }): Promise<StoredGatewayExecutionAssignment>;
  resolveExecutionAssignment(input: {
    taskId: string;
    slotId: string;
  }): Promise<StoredGatewayExecutionAssignment | null>;
  issueExecutionModelKey(input: GatewayExecutionModelKeyInput): Promise<string>;
  reports: ExecutionReportStore;
  flushExecutionReports(): Promise<{ sent: number; failed: number }>;
  resolvePluginScope(input: {
    workerSessionId: string;
    taskId: string;
    projectId: string;
  }): Promise<TrustedPluginScope | null>;
  modelRelay: ModelRelay | null;
  modelAliases: readonly string[];
  modelSites: ModelSiteStore;
  projectBindings: ProjectBindingStore;
  mountRegistry: ReturnType<typeof createSqliteMountRegistry> | null;
  storageSources: ReturnType<typeof createStorageSourceStore> | null;
  projectBindingSyncStatus(): ProjectBindingSyncStatus;
  syncProjectBindings(): Promise<{ synced: boolean; count: number; code?: string }>;
  syncTaskIntents(): Promise<{ synced: boolean; count: number; code?: string }>;
  refreshModelRouting(): Promise<void>;
  reportInventory(): Promise<boolean>;
  handleModelSiteChanged(input: {
    siteId: string;
    reason: "created" | "updated" | "rotated" | "enabled" | "disabled" | "deleted";
  }): Promise<void>;
  workerSupervisor: WorkerSupervisor | null;
  /** Worker 实跑镜像 digest/包版本核对与漂移阻断（U10.1）。 */
  workerImageVerifier: WorkerRuntimeVersionVerifier;
  logs: GatewayLogService;
  /** 历史日志清理运行时（策略/预演/执行/审计）。 */
  logCleanup: ReturnType<typeof createLogCleanupRuntime>;
  /** 执行报告落盘器：把网关收到的 Worker 报告写成 worker.jsonl。 */
  logAttemptRecorder: ReturnType<typeof createLogAttemptRecorder>;
  scheduler: ReturnType<typeof createTaskDispatcher>;
  settings: GatewaySettingsStore;
  platformFetch: typeof fetch;
  gatewayPrivateKey: ReturnType<typeof createPrivateKey>;
  gatewayPublicKey: ReturnType<typeof createPublicKey>;
  readiness(): Promise<ReadinessReport>;
  close(): void;
}

/**
 * 尝试预算：优先取 assignment 冻结的 modelPolicy.budgetMicroUsd；
 * 缺失时退回 2 美元，避免固定额度让所有尝试“看起来配过”。
 */
function attemptBudgetMicroUsd(assignment: { executionSnapshot?: unknown }): number {
  const snapshot = assignment.executionSnapshot && typeof assignment.executionSnapshot === "object"
    ? assignment.executionSnapshot as Record<string, unknown>
    : {};
  const policy = snapshot.modelPolicy && typeof snapshot.modelPolicy === "object"
    ? snapshot.modelPolicy as Record<string, unknown>
    : {};
  const value = policy.budgetMicroUsd;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 2_000_000;
}

export async function initializeGatewayRuntime(
  input: InitializeGatewayRuntimeInput,
): Promise<GatewayRuntime> {
  let mountRegistry: ReturnType<typeof createSqliteMountRegistry> | null = null;
  let storageSourceStore: ReturnType<typeof createStorageSourceStore> | null = null;
  let heartbeatTimer: NodeJS.Timeout | undefined;
  let projectSyncTimer: NodeJS.Timeout | undefined;
  let intentPollTimer: NodeJS.Timeout | undefined;
  const sessionIdFor = (taskId: string, attemptId: string) => {
    const legacy = `task-session:${taskId}:${attemptId}`;
    return legacy.length <= 191 ? legacy : `ws-${createHash("sha256").update(`${taskId}\0${attemptId}`).digest("hex").slice(0, 32)}`;
  };
  let migrationPollTimer: NodeJS.Timeout | undefined;
  let smartTeamPollTimer: NodeJS.Timeout | undefined;
  let logCleanupTimer: NodeJS.Timeout | undefined;
  let smartTeamWorkerExecutor: { wire(executor: import("../scheduler/smart-team-attempt-poller").SmartTeamAttemptExecutor): void } | null = null;
  let lastHeartbeatFailure: string | null = null;
  let lastSuccessfulHeartbeatAt: Date | null = null;
  let reportFlushInFlight = false;
  let devicePrivateKey: ReturnType<typeof createPrivateKey> | null = null;
  let devicePublicKey: ReturnType<typeof createPublicKey> | null = null;
  const database = await openGatewayDatabase({
    path: join(input.dataDir, "gateway.db"),
    mode: "single",
    dataDir: input.dataDir,
  });
  const haWiring = input.ha ?? null;
  const assertHaLeader = async (operation: LeaderCriticalOperation): Promise<void> => {
    if (!haWiring) return;
    await haWiring.guard.assertLeader({
      groupId: haWiring.groupId,
      epoch: haWiring.currentEpoch(),
      operation,
    });
  };
  try {
    const logsRoot = input.logsRoot ?? "/logs";
    const logIndex = createLogIndexStore(database);
    const logReader = createLogReader({ index: logIndex });
    const logsSource: LogsConsoleSource = {
      logsRoot,
      index: logIndex,
      reader: logReader,
      scan: () => logIndex.scan({ logsRoot }),
    };
    const logs: GatewayLogService = {
      index: logIndex,
      reader: logReader,
      source: logsSource,
      loadView: (query) => loadLogsConsoleView(query === undefined ? { source: logsSource } : { source: logsSource, query }),
    };
    const settings = createSqliteGatewaySettingsStore(database);
    const effectiveSettings = settings.read({
      fallback: {
        workerRuntime: null,
        modelAliases: [],
        residentSlots: input.worker?.residentSlots ?? 1,
        elasticLimit: input.worker?.elasticLimit ?? 0,
      },
    });
    const usesPersistedRuntime = effectiveSettings.runtimeSource === "persisted" && effectiveSettings.workerRuntime !== null;
    const bootstrapSlots = createWorkerBootstrapSlots(database);
    const attemptLedger = createAttemptLedger(database);
    const logCleanupRuntime = createLogCleanupRuntime({ database, index: logIndex, logsRoot });
    const configuredRuntime = usesPersistedRuntime && effectiveSettings.workerRuntime
      ? createConfiguredWorkerRuntime(effectiveSettings.workerRuntime, {
          bootstrapTokenForSlot: (slotId) => bootstrapSlots.ensure(slotId),
          listProjectMounts: async (projectSlug) => {
            if (!mountRegistry || !storageSourceStore) return [];
            return mountRegistry.list({ projectSlug }).map((mount) => {
              const source = mount.storageSourceId ? storageSourceStore?.get(mount.storageSourceId) : null;
              if (!source) return { targetPath: mount.targetPath, writable: mount.writable };
              const resolved = resolveStorageVolume(source, mount.writable);
              return {
                targetPath: mount.targetPath,
                writable: mount.writable,
                ...(resolved.ok ? { volume: resolved.volume } : {}),
              };
            });
          },
        })
      : input.worker?.runtime ?? null;
    const masterKey = await loadOrCreateMasterKey(input.dataDir);
    const sqliteVault = createSqliteVaultStore(database);
    const maintenanceAtStartup = await input.maintenance();
    let registrationInput: RegisterAndHeartbeatGatewayInput | undefined;
    if (maintenanceAtStartup.mode !== "blocked") {
      const identity = ensureDeviceIdentity({
        database,
        masterKey,
        installationId: input.installationId,
      });
      devicePrivateKey = createPrivateKey(masterKey.decrypt(identity.encryptedPrivateKey));
      devicePublicKey = createPublicKey(identity.publicKey);
      const existingRegistration = readGatewayRegistrationMetadata(database);
      lastSuccessfulHeartbeatAt = readLastSuccessfulHeartbeat(database);
      if (input.platform) {
        registrationInput = {
          database,
          apiBaseUrl: input.platform.apiBaseUrl,
          companyId: input.platform.companyId,
          haGroupId: input.platform.haGroupId,
          installationId: input.installationId,
          role: input.platform.role,
          endpoint: input.platform.endpoint,
          publicKey: identity.publicKey,
          privateKey: devicePrivateKey,
          fingerprint: publicKeyFingerprint(identity.publicKey),
          bindingToken: input.platform.bindingToken,
          onHeartbeatSuccess: (heartbeatAt) => {
            lastSuccessfulHeartbeatAt = heartbeatAt;
          },
        };
        if (input.platform.consumeBindingToken) {
          registrationInput.consumeBindingToken = input.platform.consumeBindingToken;
        }
        if (input.platform.fetch) registrationInput.fetch = input.platform.fetch;
        if (input.platform.agentVersion) registrationInput.agentVersion = input.platform.agentVersion;
        if (input.platform.imageDigest) registrationInput.imageDigest = input.platform.imageDigest;
        if (!existingRegistration || !input.registration) {
          await (input.registration ?? registerAndHeartbeatGateway)(registrationInput);
        }
        const interval = input.platform.heartbeatIntervalMs ?? 30_000;
        if (!Number.isSafeInteger(interval) || interval < 10_000) {
          throw new Error("Gateway heartbeat interval is invalid");
        }
        heartbeatTimer = setInterval(() => {
          const current = registrationInput;
          if (!current) return;
          void heartbeatGateway(current).then(() => {
            lastHeartbeatFailure = null;
          }).catch((error: unknown) => {
            lastHeartbeatFailure = heartbeatFailureCode(error);
          });
        }, interval);
        heartbeatTimer.unref();
        if (input.smartTeam) {
          // Worker 模式的执行器要等 workerSupervisor/调度器创建后才能装配，
          // 这里先用一个可延迟装配的占位执行器，避免轮询早于运行时初始化。
          const workerMode = input.smartTeam.executor === "linux_worker";
          const deferredWorkerExecutor = workerMode ? createDeferredWorkerExecutor() : null;
          smartTeamWorkerExecutor = deferredWorkerExecutor;
          const executor = workerMode ? deferredWorkerExecutor : createSmartTeamCliExecutor({
            command: input.smartTeam.cliPath,
            model: input.smartTeam.model,
            baseUrl: input.smartTeam.baseUrl,
            apiKey: async () => {
              try {
                const route = (await modelSites.listAllEnabledRoutes())
                  .find((candidate) => candidate.model === input.smartTeam!.model);
                if (route && companyId && haGroupId) {
                  const site = await modelSites.get({ projectId: route.projectId, siteId: route.siteId });
                  const secret = await modelSites.secretForRoute({
                    companyId,
                    haGroupId,
                    projectId: route.projectId,
                    siteId: route.siteId,
                    routeId: route.routeId,
                    routeVersion: route.routeVersion,
                    provider: site?.provider ?? "codex",
                    model: route.model,
                  });
                  if (secret.value.trim()) return secret.value;
                }
              } catch {
                // Fall back to the deployment key only when the model-site
                // credential is unavailable; never claim success without a key.
              }
              return input.smartTeam!.apiKey;
            },
            workspaceRoot: input.smartTeam.workspaceRoot,
          });
          const gatewayId = database.getMeta("platform.nodeId") ?? identity.nodeId;
          const common = {
            platformUrl: input.platform.apiBaseUrl,
            companyId: input.companyId,
            gatewayId,
            privateKey: devicePrivateKey,
            database,
            ...(input.platform.fetch ? { fetch: input.platform.fetch } : {}),
          };
          const workerId = `gateway:${input.installationId}`;
          let pollInFlight = false;
          const poll = () => {
            if (pollInFlight) return;
            pollInFlight = true;
            void pollSmartTeamAttempts({
              list: () => listSmartTeamAttempts(common),
              // 同一 HA 组内只有 leader 认领执行尝试。haWiring 只在配置了 HA 时存在，
              // 单机模式即视为 leader；HA 模式下用一个只读探测确认当前角色。
              isLeader: async () => {
                if (!haWiring) return true;
                try {
                  await haWiring.guard.assertLeader({
                    groupId: haWiring.groupId,
                    epoch: haWiring.currentEpoch(),
                    operation: "dispatch",
                  });
                  return true;
                } catch {
                  return false;
                }
              },
              claim: (payload) => claimSmartTeamAttempt({ ...common, ...payload }),
              report: (payload) => reportSmartTeamAttempt({ ...common, ...payload }),
              // 认领/执行/终态写网关自己的尝试账本，控制台「执行队列」据此只读展示。
              // 写账本失败不能阻断执行，因此吞掉异常只记事件。
              onAttemptState: (event) => {
                try {
                  attemptLedger.upsert(event);
                } catch (error: unknown) {
                  console.log(JSON.stringify({
                    event: "gateway_attempt_ledger_write_failed",
                    code: error && typeof error === "object" && "code" in error ? String(error.code) : "attempt_ledger_write_failed",
                  }));
                }
              },
              executor,
              workerId,
              // Worker 执行可能持续数分钟，租约必须覆盖整个执行窗口，
              // 否则下一轮 list 会看到过期租约并重复派发。
              leaseDurationMs: 30 * 60_000,
            }, {
              // 单轮并行上限：CLI 模式一个尝试就是一个子进程，默认 2 足够并行又不过载。
              maxConcurrent: input.smartTeam!.maxConcurrentAttempts ?? 2,
            }).then((outcomes) => {
              const active = outcomes.filter((outcome) => outcome.status !== "idle");
              if (active.length > 0) console.log(JSON.stringify({ event: "gateway_smart_team_attempt_poll", outcomes: active }));
            }).catch((error: unknown) => {
              const code = error && typeof error === "object" && "code" in error ? String(error.code) : "smart_team_attempt_poll_failed";
              const message = error instanceof Error ? error.message : "unknown";
              console.log(JSON.stringify({ event: "gateway_smart_team_attempt_poll_error", code, message: message.slice(0, 400) }));
            }).finally(() => { pollInFlight = false; });
          };
          smartTeamPollTimer = setInterval(poll, input.smartTeam.intervalMs);
          smartTeamPollTimer.unref();
          poll();
        }
      }
    }

    const companyId = database.getMeta("platform.companyId") ?? input.companyId?.trim() ?? "";
    const haGroupId = input.platform?.haGroupId ?? input.haGroupId
      ?? database.getMeta("platform.haGroupId")
      ?? database.getIdentity()?.nodeId;
    const nodeId = database.getMeta("platform.nodeId") ?? database.getIdentity()?.nodeId;
    if (companyId && haGroupId) {
      mountRegistry = createSqliteMountRegistry({
        database,
        lockManager: createMountLockManager({
          store: createFileMountLockStore({ directory: join(input.dataDir, "mount-locks") }),
        }),
        scope: { companyId, haGroupId },
      });
      storageSourceStore = createStorageSourceStore({
        database,
        scope: { companyId, haGroupId },
      });
    }
    const hasModelSiteScope = Boolean(companyId && haGroupId && /^[a-f0-9]{32}$/u.test(haGroupId));
    const effectiveNodeId = nodeId ?? (hasModelSiteScope ? haGroupId! : null);
    const projectBindings = hasModelSiteScope
      ? createSqliteProjectBindingStore({
          database,
          scope: { companyId, haGroupId: haGroupId!, nodeId: effectiveNodeId! },
        })
      : createUnconfiguredProjectBindingStore();
    const modelSites = hasModelSiteScope
      ? createSqliteModelSiteStore({
          database,
          vault: sqliteVault,
          masterKey: primaryCredentialKey(masterKey),
          scope: { companyId, haGroupId: haGroupId!, nodeId: effectiveNodeId! },
          resolveProjectHaGroup: projectBindings.resolveHaGroup,
        })
      : createUnconfiguredModelSiteStore();
    if (registrationInput) {
      registrationInput.inventory = createInventorySnapshot(
        database,
        projectBindings,
        modelSites,
        sqliteVault,
        hasModelSiteScope,
        companyId,
        primaryCredentialKey(masterKey),
      );
      heartbeatGateway(registrationInput).catch((error: unknown) => {
        lastHeartbeatFailure = heartbeatFailureCode(error);
      });
    }
    const temporaryModelKeys = createSqliteTemporaryKeyStore(database);
    const temporaryModelKeyRequests = createTemporaryKeyRequestRegistry();
    let modelRelayBootstrap = input.modelConfigFile
      ? await initializeModelRelay({
          database,
          configFile: input.modelConfigFile,
          projectIds: [],
          temporaryKeyStore: temporaryModelKeys,
          temporaryKeyRequests: temporaryModelKeyRequests,
        })
      : hasModelSiteScope ? await initializeModelRelay({
          database,
          configFile: null,
          sites: modelSites,
          haGroupId: haGroupId!,
          companyId,
          vault: sqliteVault,
          masterKey: primaryCredentialKey(masterKey),
          temporaryKeyStore: temporaryModelKeys,
          temporaryKeyRequests: temporaryModelKeyRequests,
          ...(input.modelUpstreamFetch ? { upstreamFetch: input.modelUpstreamFetch } : {}),
        }) : { modelRelay: null, routes: [] };
    let modelRelay = modelRelayBootstrap.modelRelay;
    let modelRoutes = modelRelayBootstrap.routes;
    const refreshModelRouting = async () => {
      modelRelayBootstrap = input.modelConfigFile
        ? await initializeModelRelay({
            database,
            configFile: input.modelConfigFile,
            projectIds: [],
            temporaryKeyStore: temporaryModelKeys,
            temporaryKeyRequests: temporaryModelKeyRequests,
          })
        : hasModelSiteScope ? await initializeModelRelay({
            database,
            configFile: null,
            sites: modelSites,
            haGroupId: haGroupId!,
            companyId,
            vault: sqliteVault,
            masterKey: primaryCredentialKey(masterKey),
            temporaryKeyStore: temporaryModelKeys,
            temporaryKeyRequests: temporaryModelKeyRequests,
            ...(input.modelUpstreamFetch ? { upstreamFetch: input.modelUpstreamFetch } : {}),
          }) : { modelRelay: null, routes: [] };
      modelRelay = modelRelayBootstrap.modelRelay;
      modelRoutes = modelRelayBootstrap.routes;
    };
    const readProjectBindingSyncStatus = (): ProjectBindingSyncStatus => {
      if (!hasModelSiteScope) {
        return {
          status: "not_configured",
          lastAttemptAt: null,
          lastSuccessAt: null,
          lastErrorCode: "gateway_project_sync_scope_unconfigured",
          projectCount: 0,
        };
      }
      const lastAttemptAt = database.getMeta("platform.projectSync.lastAttemptAt");
      const lastSuccessAt = database.getMeta("platform.projectSync.lastSuccessAt");
      const lastErrorCode = database.getMeta("platform.projectSync.lastErrorCode");
      const rawCount = Number(database.getMeta("platform.projectSync.projectCount") ?? "0");
      const projectCount = Number.isSafeInteger(rawCount) && rawCount >= 0 ? rawCount : 0;
      return {
        status: lastErrorCode ? "error" : lastSuccessAt ? "success" : "not_attempted",
        lastAttemptAt,
        lastSuccessAt,
        lastErrorCode: lastErrorCode || null,
        projectCount,
      };
    };
    const syncProjectBindings = async () => {
      if (!hasModelSiteScope) {
        return { synced: false, count: 0, code: "gateway_project_sync_scope_unconfigured" };
      }
      const attemptedAt = new Date().toISOString();
      database.setMeta("platform.projectSync.lastAttemptAt", attemptedAt);
      try {
        const registeredGatewayId = database.getMeta("platform.nodeId");
        const privateKey = input.platform
          ? createPrivateKey(masterKey.decrypt(ensureDeviceIdentity({
              database,
              masterKey,
              installationId: input.installationId,
            }).encryptedPrivateKey))
          : null;
        const result = await syncSignedProjectBindings({
          database,
          platformUrl: input.platform?.apiBaseUrl ?? null,
          companyId,
          haGroupId: haGroupId!,
          gatewayId: registeredGatewayId ?? "",
          privateKey,
          replace: (projects) => projectBindings.replace({
            companyId,
            haGroupId: haGroupId!,
            projects: projects.map(({ projectId, name, credentialRequirements }) => ({
              projectId,
              name,
              credentialRequirements,
            })),
          }),
          ...(input.platform?.fetch ? { fetch: input.platform.fetch } : {}),
        });
        if (!result.synced) {
          database.transaction(() => {
            database.setMeta("platform.projectSync.lastErrorCode", result.code ?? "project_sync_failed");
            database.setMeta("platform.projectSync.projectCount", "0");
          });
          return result;
        }
        await refreshModelRouting();
        const projectCount = (await projectBindings.list()).length;
        database.transaction(() => {
          database.setMeta("platform.projectSync.lastSuccessAt", new Date().toISOString());
          database.setMeta("platform.projectSync.lastErrorCode", "");
          database.setMeta("platform.projectSync.projectCount", String(projectCount));
        });
        return { ...result, count: projectCount };
      } catch (error) {
        const code = projectSyncFailureCode(error);
        database.transaction(() => {
          database.setMeta("platform.projectSync.lastErrorCode", code);
        });
        return { synced: false, count: 0, code };
      }
    };
    if (input.platform && hasModelSiteScope) {
      const projectSyncInterval = input.platform.projectSyncIntervalMs ?? 30_000;
      if (!Number.isSafeInteger(projectSyncInterval) || projectSyncInterval < 10_000) {
        throw new Error("Gateway project sync interval is invalid");
      }
      let projectSyncInFlight = false;
      const synchronizeProjects = () => {
        if (projectSyncInFlight) return;
        projectSyncInFlight = true;
        void syncProjectBindings().catch(() => undefined).finally(() => {
          projectSyncInFlight = false;
        });
      };
      synchronizeProjects();
      projectSyncTimer = setInterval(synchronizeProjects, projectSyncInterval);
      projectSyncTimer.unref();
    }
    const handleModelSiteChanged = async (change: {
      siteId: string;
      reason: "created" | "updated" | "rotated" | "enabled" | "disabled" | "deleted";
    }) => {
      if (change.reason === "rotated" || change.reason === "disabled" || change.reason === "deleted") {
        await revokeTaskModelKeysForSite(
          { siteId: change.siteId },
          temporaryModelKeys,
          temporaryModelKeyRequests,
        );
      }
      await refreshModelRouting();
      void reportInventory().catch(() => false);
    };
    async function reportInventory(): Promise<boolean> {
      if (!registrationInput) return false;
      try {
        await heartbeatGateway(registrationInput);
        lastHeartbeatFailure = null;
        return true;
      } catch (error) {
        lastHeartbeatFailure = heartbeatFailureCode(error);
        return false;
      }
    }
    const workerRuntime = usesPersistedRuntime && effectiveSettings.workerRuntime && configuredRuntime
      ? {
          dataRoot: effectiveSettings.workerRuntime.dataRoot,
          residentSlots: effectiveSettings.concurrency.residentSlots,
          elasticLimit: effectiveSettings.concurrency.elasticLimit,
          runtime: configuredRuntime,
          gatewayEndpoint: effectiveSettings.workerRuntime.gatewayEndpoint,
        }
      : input.worker;
    const storage = workerRuntime
      ? createPosixDataStorage({
          dataRoot: workerRuntime.dataRoot,
          isMounted: async () => true,
          remount: async () => undefined,
        })
      : null;
    const workerImageDrift = createSqliteWorkerImageDriftStore(database);
    const workerSupervisor = workerRuntime
      ? createWorkerSupervisor({
          database,
          dataRoot: workerRuntime.dataRoot,
          runtime: workerRuntime.runtime,
          residentSlots: workerRuntime.residentSlots,
          elasticLimit: workerRuntime.elasticLimit,
          imageDriftBlocked: (slotId) => workerImageDrift.isBlocked(slotId),
          // 槽位销毁必须同时撤销长期引导令牌，否则销毁后旧令牌仍能换到会话。
          onSlotDestroyed: (slotId: string) => bootstrapSlots.revoke(slotId),
          workerImage: () => {
            const selected = settings.read({
              fallback: {
                workerRuntime: null,
                modelAliases: [],
                residentSlots: workerRuntime.residentSlots,
                elasticLimit: workerRuntime.elasticLimit,
              },
            }).workerImageVersion;
            if (selected) {
              return {
                imageReference: selected.imageReference,
                imageDigest: selected.digest,
                imageVersionId: selected.versionId,
              };
            }
            // 未选择平台版本时，使用已配置的不可变运行时镜像作为本地冻结版本；
            // 版本 ID 由镜像引用稳定派生，保证同一镜像在重启/上报中保持一致。
            const configuredImage = input.worker?.image;
            if (!configuredImage) return null;
            const match = /^(?<reference>[^\s]+)@(?<digest>sha256:[a-f0-9]{64})$/u.exec(configuredImage);
            const reference = match?.groups?.["reference"];
            const digest = match?.groups?.["digest"];
            if (typeof reference !== "string" || typeof digest !== "string") return null;
            return {
              imageReference: reference,
              imageDigest: digest,
              imageVersionId: createHash("md5").update(configuredImage).digest("hex"),
            };
          },
          onTaskReleased: ({ taskId }) => {
            revokeTaskCredentialAssignment(database, { taskId });
            revokeTaskModelKeysForTask({ taskId }, database);
          },
        })
      : null;
    if (workerSupervisor && haGroupId) {
      // 启动时先把常驻槽位补齐，避免“容量配置 3 个、页面只有 2 个槽位”的不一致。
      void workerSupervisor.scaleSlots({
        haGroupId,
        residentSlots: workerRuntime?.residentSlots ?? 1,
        elasticLimit: workerRuntime?.elasticLimit ?? 0,
        fencingEpoch: 1,
      }).catch((error: unknown) => {
        console.log(JSON.stringify({
          event: "gateway_slot_scale_failed",
          code: error && typeof error === "object" && "code" in error ? String(error.code) : "slot_scale_failed",
        }));
      });
    }
    if (effectiveSettings.restartRequired) settings.acknowledgeRestart();
    const taskStore = createSqliteTaskStore(database);
    const dispatchQueue = createSqliteDispatchQueue(database);
    const budgetLedger = createSqliteBudgetLedger(database);
    const scheduler = createTaskDispatcher({
      store: taskStore,
      queue: dispatchQueue,
      ...(haWiring
        ? {
            leaderGuard: haWiring.guard,
            currentLeaderEpoch: () => haWiring.currentEpoch(),
          }
        : {}),
      reserveTask: async (task: DispatchTask) => {
        if (!workerSupervisor) throw new Error("worker_runtime_not_configured");
        const lease = await workerSupervisor.prepareTask({
          taskId: task.taskId,
          haGroupId: task.haGroupId,
          projectSlug: task.projectSlug,
          taskShortId: task.taskShortId,
          capabilities: task.capabilities,
          fencingEpoch: task.gatewayEpoch,
        });
        if (task.credentialRequirements.length > 0) {
          await saveTaskCredentialAssignment(database, {
            workerSessionId: sessionIdFor(task.taskId, task.attemptId),
            attemptId: task.attemptId,
            taskId: task.taskId,
            projectId: task.projectId,
            slotId: lease.slotId,
            pluginCredentialScopes: task.credentialRequirements.map((requirement) => ({
              name: requirement.name,
              purpose: requirement.purpose,
            })),
            credentialRequirements: task.credentialRequirements.map((requirement) => ({ ...requirement })),
          });
        }
        return {
          taskId: lease.taskId,
          slotId: lease.slotId,
          taskPath: lease.taskPath,
          fencingEpoch: lease.fencingEpoch,
        };
      },
      releaseTask: async ({ taskId, fencingEpoch, reason }) => {
        if (!workerSupervisor) throw new Error("worker_runtime_not_configured");
        await workerSupervisor.releaseTask({ taskId, fencingEpoch, reason });
      },
      prepareTask: async (task) => {
        const recordFailure = (error: unknown) => database.transaction(() => database.setMeta(
          "execution.assignment.lastErrorCode",
          gatewayFailureCode(error, "gateway_execution_assignment_unavailable"),
        ));
        const pinned = task.modelPolicy.siteId !== undefined;
        if (!input.platform) {
          if (pinned) throw gatewayRuntimeError("gateway_execution_assignment_unavailable");
          return undefined;
        }
        try {
          const finish = await preparePlatformExecutionAssignment(task);
          return async (lease) => {
            try {
              await finish(lease);
              database.transaction(() => database.setMeta("execution.assignment.lastErrorCode", ""));
            } catch (error) {
              recordFailure(error);
              if (pinned) throw error;
            }
          };
        } catch (error) {
          recordFailure(error);
          if (pinned || gatewayFailureCode(error, "") === "gateway_execution_model_policy_mismatch") throw error;
          // Legacy offline work keeps its existing start behavior without a platform assignment.
          return undefined;
        }
      },
      startWorker: async ({ taskId, fencingEpoch, projectId, attemptId, slotId }) => {
        const session = await issueWorkerSession({ taskId, attemptId, projectId, slotId });
        try {
          await workerSupervisor!.startTask({
            taskId,
            fencingEpoch,
            gatewaySession: {
              endpoint: workerRuntime?.gatewayEndpoint ?? workerSessionEndpoint(input),
              token: session.token,
            },
          });
        } catch (error) {
          workerSessions.revoke(session.token);
          throw error;
        }
      },
      currentBudgetVersion: (taskId) => budgetLedger.currentVersion(taskId),
      routeAvailable: async (routeRef) => modelRoutes.some((route) => (
        route.channelId === routeRef
        || route.model === routeRef
        || route.routeId === routeRef
        || (routeRef === "gateway-default" && route.model === "gateway-default")
      )),
      credentialAvailable: async ({ projectId, name, purpose, version }) => {
        if (!await projectBindings.resolveHaGroup(projectId)) {
          return { ok: false, reason: "credential_missing" };
        }
        const credential = (await sqliteVault.listMetadata({ companyId, projectId }))
          .find((candidate) => candidate.name === name);
        if (!credential || credential.status !== "configured") {
          return { ok: false, reason: "credential_missing" };
        }
        if (credential.purpose !== purpose) {
          return { ok: false, reason: "credential_purpose_mismatch" };
        }
        if (credential.version !== version) {
          return { ok: false, reason: "credential_version_stale" };
        }
        return { ok: true };
      },
      workerAvailable: async () => Boolean(workerSupervisor),
      capabilityAvailable: async ({ capability }) => (
        capability !== "credential.use" && !capability.startsWith("plugin:")
      ),
    });

    const dispatchQueuedTasks = async () => {
      if (input.disableLegacyLoopExecution) return;
      while (haGroupId && await workerSupervisor) {
        const decision = await scheduler.dispatchNext({
          companyId,
          haGroupId,
          now: new Date(),
        });
        if (decision.status !== "dispatched") {
          if (decision.reason !== "queue_empty") {
            console.log(JSON.stringify({
              event: "gateway_dispatch_blocked",
              reason: decision.reason,
              taskId: "taskId" in decision ? decision.taskId : null,
            }));
          }
          break;
        }
      }
    };

    const syncTaskIntents = async () => {
      if (!input.platform || !devicePrivateKey || !companyId || !haGroupId) {
        return { synced: false, count: 0, code: "gateway_task_intent_scope_unconfigured" };
      }
      const gatewayId = database.getMeta("platform.nodeId");
      if (!gatewayId) return { synced: false, count: 0, code: "gateway_registration_unavailable" };
      const result = await fetchPlatformTaskIntents({
        platformUrl: input.platform.apiBaseUrl,
        companyId,
        haGroupId,
        gatewayId,
        database,
        privateKey: devicePrivateKey,
        fetch: input.platform.fetch ?? fetch,
      }).catch(async (error: unknown) => {
        await dispatchQueuedTasks();
        throw error;
      });
      if (!result.ok) {
        await dispatchQueuedTasks();
        return { synced: false, count: 0, code: result.code };
      }
      for (const intent of result.intents) {
        await budgetLedger.addBudget({
          taskId: intent.taskId,
          budgetVersion: intent.budgetVersion,
          limitMicroUsd: intent.budgetLimitMicroUsd,
        }).catch((error: unknown) => {
          if (!error || typeof error !== "object" || !("code" in error)
            || error.code !== "gateway_budget_version_stale") throw error;
        });
        await dispatchQueue.enqueue(queueEntryFromIntent(intent, new Date()));
      }
      await dispatchQueuedTasks();
      if (result.intents.length > 0) {
        console.log(JSON.stringify({ event: "gateway_task_intents_synced", count: result.intents.length }));
      }
      return { synced: true, count: result.intents.length };
    };
    if (input.platform && hasModelSiteScope && !input.disableLegacyLoopExecution) {
      const intentPollInterval = input.platform.intentPollIntervalMs ?? 10_000;
      if (!Number.isSafeInteger(intentPollInterval) || intentPollInterval < 10_000) {
        throw new Error("Gateway task intent poll interval is invalid");
      }
      let intentPollInFlight = false;
      const pollTaskIntents = () => {
        if (intentPollInFlight) return;
        intentPollInFlight = true;
        void syncTaskIntents().catch(() => undefined).finally(() => {
          intentPollInFlight = false;
        });
      };
      pollTaskIntents();
      intentPollTimer = setInterval(pollTaskIntents, intentPollInterval);
      intentPollTimer.unref();
    }

    if (input.platform && hasModelSiteScope && devicePrivateKey && effectiveNodeId) {
      const migrationPollInterval = input.platform.migrationPollIntervalMs ?? 60_000;
      if (!Number.isSafeInteger(migrationPollInterval) || migrationPollInterval < 10_000) {
        throw new Error("Gateway migration poll interval is invalid");
      }
      let migrationPollInFlight = false;
      const pollMigrations = () => {
        if (migrationPollInFlight) return;
        migrationPollInFlight = true;
        void pullGatewayMigrationPackages({
          platformUrl: input.platform!.apiBaseUrl,
          companyId,
          gatewayId: effectiveNodeId,
          database,
          privateKey: devicePrivateKey!,
          receiver: {
            database,
            vault: sqliteVault,
            siteStore: modelSites,
            masterKey: primaryCredentialKey(masterKey),
            resolveProjectHaGroup: projectBindings.resolveHaGroup,
          },
          scope: {
            companyId,
            haGroupId: haGroupId!,
            gatewayId: effectiveNodeId,
            databasePath: join(input.dataDir, "gateway.db"),
            dataDir: input.dataDir,
            backupDir: join(input.dataDir, "migration-backups"),
          },
          ...(input.platform!.fetch ? { fetch: input.platform!.fetch } : {}),
        }).then((result) => {
          try {
            database.transaction(() => {
              database.setMeta("platform.migration.lastResult", JSON.stringify(result));
              database.setMeta("platform.migration.lastRunAt", new Date().toISOString());
            });
          } catch {
            // Runtime is shutting down; the poll result is ephemeral.
          }
        }).catch(() => {
          try {
            database.transaction(() => {
              database.setMeta("platform.migration.lastRunAt", new Date().toISOString());
              database.setMeta("platform.migration.lastResult", JSON.stringify({ ok: false, code: "gateway_migration_failed" }));
            });
          } catch {
            // Runtime is shutting down; the poll result is ephemeral.
          }
        }).finally(() => {
          migrationPollInFlight = false;
        });
      };
      pollMigrations();
      migrationPollTimer = setInterval(pollMigrations, migrationPollInterval);
      migrationPollTimer.unref();
    }

    const credentialMasterKey = primaryCredentialKey(masterKey);
    const runtimeVault: RuntimeVault = {
      put: async (credential) => {
        await assertHaLeader("credential-write");
        return sqliteVault.put({
          ...credential,
          companyId: input.companyId,
          masterKey: primaryCredentialKey(masterKey),
        });
      },
      readLatest: (credential) => sqliteVault.readLatest({
        ...credential,
        companyId: input.companyId,
        masterKey: primaryCredentialKey(masterKey),
      }),
      revoke: (credential) => sqliteVault.revoke({ ...credential, companyId: input.companyId }),
      readMetadata: (credential) => sqliteVault.readMetadata({
        ...credential,
        companyId: input.companyId,
      }),
      delete: async (credential) => {
        await assertHaLeader("credential-write");
        return sqliteVault.delete({ ...credential, companyId: input.companyId });
      },
      listMetadata: (credential) => sqliteVault.listMetadata({ ...credential, companyId: input.companyId }),
      listAudit: (credential) => sqliteVault.listAudit({ ...credential, companyId: input.companyId }),
      listUsageSummary: (credential) => sqliteVault.listUsageSummary({
        ...credential,
        companyId: input.companyId,
      }),
    };
    const credentialStore = createSqliteCredentialGrantStore({
      database,
      vault: sqliteVault,
      companyId: input.companyId,
      masterKey: primaryCredentialKey(masterKey),
    });
    const credentials = createCredentialGrantService(credentialStore);
    const workerSessions = createSqliteWorkerSessionRegistry(database, credentials);
    const executionAssignments = createGatewayExecutionAssignmentStore(database);
    const reports = createExecutionReportStore(database);
    /**
     * 执行报告落盘：把网关已收到的 Worker 事件写成 worker.jsonl，
     * 并把尝试元数据交给清理运行时，日志中心与清理预演才有真实数据。
     */
    const logAttemptRecorder = createLogAttemptRecorder({
      logsRoot,
      spoolRoot: input.logSpoolRoot ?? null,
      index: logIndex,
      onAttemptRecorded: (meta) => {
        try {
          logCleanupRuntime?.recordAttempt(meta);
        } catch {
          // 元数据登记失败不影响已落盘的日志正文。
        }
      },
    });
    const platformReporter = createExecutionPlatformReporter({
      database,
      reports,
      apiBaseUrl: input.platform?.apiBaseUrl ?? null,
      privateKey: input.platform
        ? createPrivateKey(masterKey.decrypt(ensureDeviceIdentity({ database, masterKey, installationId: input.installationId }).encryptedPrivateKey))
        : null,
      ...(input.platform?.fetch ? { fetch: input.platform.fetch } : {}),
    });
    const reportFlushTimer = input.platform
      ? scheduleBackgroundFlush(() => {
          if (reportFlushInFlight) return;
          reportFlushInFlight = true;
          void flushExecutionReports({ reports, reporter: platformReporter })
            .catch(() => undefined)
            .finally(() => { reportFlushInFlight = false; });
        })
      : null;
    reportFlushTimer?.unref();

    /**
     * 清理调度：每 15 分钟 tick 一次，只有落在清理窗口内且本节点为 leader 时才真正执行；
     * 当日批次号稳定，重复 tick 幂等。
     */
    const logCleanupScheduler = createLogCleanupScheduler({
      cleanup: logCleanupRuntime,
      isLeader: async () => {
        if (!haWiring) return true;
        try {
          await haWiring.guard.assertLeader({
            groupId: haWiring.groupId,
            epoch: haWiring.currentEpoch(),
            operation: "dispatch",
          });
          return true;
        } catch {
          return false;
        }
      },
    });
    logCleanupTimer = setInterval(() => {
      void logCleanupScheduler.runOnce().then((outcome) => {
        if (outcome.status !== "skipped") {
          console.log(JSON.stringify({ event: "gateway_log_cleanup", outcome }));
        }
      }).catch(() => undefined);
    }, 15 * 60_000);
    logCleanupTimer.unref();

    const issueWorkerSession = async (worker: {
      taskId: string;
      attemptId: string;
      projectId: string;
      slotId: string;
    }) => {
      await assertHaLeader("sign-session");
      const workerSessionId = sessionIdFor(worker.taskId, worker.attemptId);
      if (!await credentials.readAssignment(workerSessionId)) {
        await saveTaskCredentialAssignment(database, {
          workerSessionId,
          attemptId: worker.attemptId,
          taskId: worker.taskId,
          projectId: worker.projectId,
          slotId: worker.slotId,
          pluginCredentialScopes: [],
          credentialRequirements: [],
        });
      }
      const token = workerSessions.issue({
        workerSessionId,
        attemptId: worker.attemptId,
        taskId: worker.taskId,
        projectId: worker.projectId,
        slotId: worker.slotId,
      });
      const row = database.queryOne(`
        SELECT expires_at FROM gateway_worker_sessions
        WHERE token_hash = ? AND revoked_at IS NULL
      `, createHash("sha256").update(token).digest("hex"));
      if (!row) throw new Error("worker_session_issue_failed");
      return { token, expiresAt: String(row.expires_at) };
    };

    /**
     * 用引导令牌为槽位签发一条短期会话。
     * 身份来源用 gateway_worker_tasks 里的明文 task_id：凭据分配表存的是摘要，
     * 再由 issueWorkerSession 二次摘要会套两层，无法还原真实身份。
     */
    const issueSlotSession = async (slotId: string): Promise<{ token: string; expiresAt: string } | null> => {
      const row = database.queryOne(
        "SELECT task_id FROM gateway_worker_tasks WHERE slot_id = ?",
        slotId,
      );
      if (!row) return null;
      const taskId = String(row.task_id);
      const attemptId = taskId.startsWith("smart-team-attempt:")
        ? taskId.slice("smart-team-attempt:".length)
        : taskId;
      // 真实项目 ID 在执行分配里，不能拿 companyId 顶替。
      const stored = database.queryOne(
        "SELECT assignment_json FROM gateway_worker_execution_assignments WHERE slot_id = ?",
        slotId,
      );
      if (!stored) return null;
      let projectId = "";
      try {
        const parsed = JSON.parse(String(stored.assignment_json)) as { projectId?: unknown };
        if (typeof parsed.projectId === "string") projectId = parsed.projectId;
      } catch {
        return null;
      }
      if (!projectId) return null;
      try {
        return await issueWorkerSession({ taskId, attemptId, projectId, slotId });
      } catch {
        return null;
      }
    };

    /**
     * 把平台下发的 assignment 主体与网关本地冻结事实合成为可执行 assignment。
     * 只有本地模型路由/Worker 池标识是网关独有的，其余身份字段全部来自平台。
     */
    async function preparePlatformExecutionAssignment(task: DispatchTask) {
      const platform = input.platform;
      if (!platform || !devicePrivateKey) {
        throw gatewayRuntimeError("gateway_execution_assignment_unavailable");
      }
      const gatewayId = database.getMeta("platform.nodeId") ?? database.getIdentity()?.nodeId ?? "";
      const companyId = database.getMeta("platform.companyId") ?? input.companyId;
      if (!gatewayId) throw gatewayRuntimeError("gateway_execution_assignment_unavailable");
      const fetched = await fetchPlatformExecutionAssignment({
        platformUrl: platform.apiBaseUrl,
        companyId,
        taskId: task.taskId,
        gatewayId,
        database,
        privateKey: devicePrivateKey,
        fetch: platform.fetch ?? fetch,
      });
      if (!fetched.ok) throw gatewayRuntimeError(fetched.code);
      const assignment = fetched.assignment;
      const policy = assignment.executionContext.modelPolicy;
      if ((task.modelPolicy.siteId !== undefined || policy.siteId !== undefined) && (
        task.modelPolicy.siteId !== policy.siteId || task.modelPolicy.provider !== policy.provider ||
        task.modelPolicy.model !== policy.model || task.projectId !== assignment.projectId
      )) {
        throw gatewayRuntimeError("gateway_execution_model_policy_mismatch");
      }
      const executionSnapshot = await gatewayExecutionSnapshotFor(assignment, { taskId: task.taskId, companyId, gatewayId });
      return async (lease: { slotId: string; fencingEpoch: number }) => {
        await executionAssignments.put({
          taskId: task.taskId,
          slotId: lease.slotId,
          assignment: {
            taskId: task.taskId,
            slotId: lease.slotId,
            workerKind: "linux",
            agentRunId: assignment.agentRunId,
            projectId: assignment.projectId,
            loopRunId: assignment.loopRunId,
            loopNodeRunId: assignment.loopNodeRunId,
            loopNodeAttemptId: assignment.loopNodeAttemptId,
            attemptNo: assignment.attemptNo,
            leaseGeneration: lease.fencingEpoch,
            acceptedThroughSequence: assignment.acceptedThroughSequence,
            prompt: assignment.prompt,
            executionSnapshot,
            credentialRequirements: assignment.credentialRequirements.map((requirement) => ({ ...requirement })),
            executionCredentials: { apiKey: "" },
          },
        });
      };
    }

    async function gatewayExecutionSnapshotFor(
      assignment: PlatformExecutionAssignment,
      identity: { taskId: string; companyId: string; gatewayId: string },
    ): Promise<Record<string, unknown>> {
      const policy = assignment.executionContext.modelPolicy;
      const byModel = modelRoutes.filter((route) => route.model === policy.model);
      const byProvider = byModel.filter((route) => route.provider === policy.provider);
      let route = byProvider.length === 1 ? byProvider[0] : byModel.length === 1 ? byModel[0] : undefined;
      if (policy.siteId !== undefined) {
        // Relay provider names describe the wire protocol, not the configured site provider.
        // Check the latter against the scoped site metadata; do not fall back by model.
        const site = await modelSites.get({ projectId: assignment.projectId, siteId: policy.siteId });
        if (!haGroupId || !site || site.provider !== policy.provider || site.status !== "enabled" || site.health === "unavailable") {
          throw gatewayRuntimeError("gateway_execution_model_route_unavailable");
        }
        const scopedRoutes = (await modelSites.listEnabledRoutes({ companyId: identity.companyId, haGroupId, projectId: assignment.projectId }))
          .filter((item) => item.siteId === policy.siteId && item.model === policy.model);
        if (scopedRoutes.length !== 1) throw gatewayRuntimeError(scopedRoutes.length > 1
          ? "gateway_execution_model_route_ambiguous" : "gateway_execution_model_route_unavailable");
        const [pinned] = scopedRoutes;
        const matching = byModel.filter((item) => item.siteId === policy.siteId && item.routeId === pinned!.routeId
          && item.routeVersion === pinned!.routeVersion && item.protocol === pinned!.protocol);
        if (matching.length !== 1) throw gatewayRuntimeError(matching.length > 1
          ? "gateway_execution_model_route_ambiguous" : "gateway_execution_model_route_unavailable");
        route = matching[0];
      }
      if (!route) {
        throw gatewayRuntimeError(byModel.length > 1
          ? "gateway_execution_model_route_ambiguous"
          : "gateway_execution_model_route_unavailable");
      }
      if (!route.siteId || !route.routeId) {
        throw gatewayRuntimeError("gateway_execution_model_route_unavailable");
      }
      const reasoningEffort = ["low", "medium", "high", "xhigh"].includes(policy.reasoningEffort ?? "")
        ? policy.reasoningEffort
        : "high";
      const allowedBranches = assignment.executionContext.repository?.branchPolicy.allowedBranches
        .filter((pattern) => isWorkerBranchPattern(pattern));
      const repository = assignment.executionContext.repository;
      const workerImage = freezeWorkerImageSnapshot(settings.read({
        fallback: { workerRuntime: null, modelAliases: [], residentSlots: 1, elasticLimit: 0 },
      }).workerImageVersion);
      return {
        version: 1,
        ...(workerImage ? { workerImage } : {}),
        workerPoolId: createHash("md5")
          .update(`gateway-worker-pool\0${identity.companyId}\0${identity.gatewayId}`)
          .digest("hex"),
        // 平台未给出资源策略摘要时，用冻结执行上下文的稳定摘要作为版本标识。
        resourcePolicyVersion: assignment.executionContext.resourcePolicyVersion
          ?? `sha256:${createHash("sha256").update(JSON.stringify(assignment.executionContext)).digest("hex")}`,
        ...(repository
          ? {
              repository: {
                url: repository.url,
                branch: repository.branch,
                branchPolicy: {
                  allowedBranches: allowedBranches && allowedBranches.length > 0
                    ? allowedBranches
                    : [repository.branch],
                },
              },
            }
          : {}),
        model: {
          provider: route.provider === "anthropic" || route.protocol === "anthropic_messages"
            ? "claude"
            : (policy.siteId !== undefined ? policy.provider : route.provider) === "deepseek" ? "deepseek" : "codex",
          siteId: route.siteId,
          routeId: route.routeId,
          endpoint: modelRelayEndpoint(),
          apiKeyReference: createHash("md5")
            .update(`gateway-model-key-reference\0${identity.taskId}`)
            .digest("hex"),
          model: route.model,
          reasoningEffort,
        },
        resources: { ...assignment.executionContext.resources },
        deliveryPolicy: { ...assignment.executionContext.deliveryPolicy },
        grants: [...assignment.executionContext.grants],
        logPolicy: { redactCredentials: true },
      };
    }

    /**
     * 为一次性模型调用（规划/路由）准备预算与密钥。
     *
     * 中继用密钥行里的摘要 taskId 查预算，必须用 modelScopeDigest 登记，
     * 否则每次请求都 gateway_budget_missing。
     */
    async function prepareOneShotModelCall(call: {
      taskId: string;
      projectId: string;
      route: { siteId: string; routeId: string; routeVersion: number; provider: string; model: string };
    }): Promise<string | null> {
      await budgetLedger.addBudget({
        taskId: modelScopeDigest(call.taskId),
        budgetVersion: 1,
        limitMicroUsd: 1_000_000,
      }).catch((error: unknown) => {
        if (!error || typeof error !== "object" || !("code" in error)
          || (error as { code?: unknown }).code !== "gateway_budget_version_stale") throw error;
      });
      const nodeId = database.getMeta("platform.nodeId") ?? database.getIdentity()?.nodeId ?? "";
      const key = await issueTaskModelKey({
        taskId: call.taskId,
        companyId: database.getMeta("platform.companyId") ?? input.companyId,
        gatewayId: nodeId,
        haGroupId: input.platform?.haGroupId ?? input.haGroupId ?? nodeId,
        nodeId,
        projectId: call.projectId,
        siteId: call.route.siteId,
        routeId: call.route.routeId,
        routeVersion: call.route.routeVersion,
        provider: relayProviderForAgentProvider(call.route.provider),
        model: call.route.model,
        expiresWithTask: true,
      }, temporaryModelKeys);
      return key.token;
    }

    /**
     * 选一个真正有凭据的模型。
     *
     * 网关只有被签发过密钥的模型才能调用；用 enabledRoutes[0] 会选到
     * 没有凭据的模型，中继直接失败（表现为返回空字符串）。
     */
    async function pickModelWithCredential(candidates: readonly string[]): Promise<string | null> {
      const active = await temporaryModelKeys.listActive().catch(() => [] as Array<{ model: string }>);
      const available = new Set(active.map((key) => key.model));
      for (const model of candidates) {
        if (available.has(model)) return model;
      }
      // 没有可用密钥时返回 null，让调用方回退，而不是发一个必然失败的请求。
      return null;
    }

    function modelRelayEndpoint(): string {
      const base = workerRuntime?.gatewayEndpoint ?? workerSessionEndpoint(input);
      return new URL("/v1/", base).toString();
    }

    // 智能团队 Worker 模式：装配真实执行器（预留槽位 → 写执行分配 → 签发会话 → 拉起 Worker）。
    if (smartTeamWorkerExecutor && workerSupervisor && input.smartTeam?.executor === "linux_worker" && companyId && haGroupId) {
      const supervisorForWorker = workerSupervisor;
      const companyForWorker = companyId;
      const groupForWorker = haGroupId;
      const gatewayIdForWorker = nodeId ?? "";
      smartTeamWorkerExecutor.wire(createSmartTeamWorkerExecutorAdapter({
        companyId: companyForWorker,
        // Worker 侧日志目录需要公司引用（派生摘要，不写正文）。
        companyRef: input.companyId,
        gatewayId: gatewayIdForWorker,
        haGroupId: groupForWorker,
        // Worker 模式的终态要主动回报平台，否则 attempt 永远停在 active。
        reportWorkerResult: async ({ attempt, workerId, leaseGeneration, status, artifactVersion, fingerprint, outputText, turns, budgetSpentMicroUsd }) => {
          if (!input.platform || !devicePrivateKey) return;
          await reportSmartTeamAttempt({
            platformUrl: input.platform.apiBaseUrl,
            companyId: input.companyId,
            gatewayId: gatewayIdForWorker,
            privateKey: devicePrivateKey,
            database,
            ...(input.platform.fetch ? { fetch: input.platform.fetch } : {}),
            requestId: attempt.requestId,
            attemptId: attempt.attemptId,
            workerId,
            leaseGeneration,
            capabilityVersionId: attempt.capabilityVersionId,
            authorizedCapabilityVersionId: attempt.capabilityVersionId,
            // 同样不用能力标识冒充摘要；平台未下发摘要时省略该字段。
            ...(attempt.capabilityVersionDigest
              ? {
                  capabilityVersionDigest: attempt.capabilityVersionDigest,
                  authorizedCapabilityVersionDigest: attempt.capabilityVersionDigest,
                }
              : {}),
            artifactVersion,
            fingerprint,
            status,
            ...(budgetSpentMicroUsd === undefined ? {} : { budgetSpentMicroUsd }),
            ...(outputText === undefined ? {} : { outputText }),
            ...(turns === undefined ? {} : { turns }),
          });
        },
        // 负责人规划：用一次模型调用产出角色分工，用于多轮执行。
        planTurns: async ({ attempt, objective, roles }) => {
          const enabledRoutes = await modelSites.listAllEnabledRoutes();
          const model = await pickModelWithCredential(enabledRoutes.map((item) => item.model));
          if (!model) return [];
          const prompt = buildExecutionPlanPrompt({ objective, roles: roles.map((role) => ({ key: role.key, name: role.name })) });
          // 中继强制要求模型密钥，规划调用必须自签一把，否则 401。
          const route = enabledRoutes.find((item) => item.model === model);
          if (!route) return [];
          const planningToken = await prepareOneShotModelCall({
            taskId: `smart-team-plan:${attempt.attemptId}`,
            projectId: attempt.requestId,
            route,
          }).catch(() => null);
          if (!planningToken) return [];
          const answer = await requestLeadRoutingCompletion({
            modelRelay, model, prompt,
            apiKey: planningToken,
            fetchImpl: input.platform?.fetch ?? fetch,
            endpoint: modelRelayEndpoint(),
          });
          // 可观测：规划调用是否拿到模型输出。
          console.log(JSON.stringify({
            event: "smart_team.plan_turns",
            hasRelay: Boolean(modelRelay), model,
            answerLength: answer?.length ?? 0,
            answerPreview: typeof answer === "string" ? answer.slice(0, 200) : null,
          }));
          if (!answer) return [];
          const plan = parseExecutionPlan(answer, roles.map((role) => ({ key: role.key, name: role.name })));
          console.log(JSON.stringify({ event: "smart_team.plan_parsed", steps: plan.steps.length }));
          return plan.steps.map((step) => ({ roleKey: step.roleKey, roleName: step.roleName, task: step.task }));
        },
        // 负责人路由：用一次模型调用判断本轮由谁承接。
        decideLeadRoute: async ({ attempt, message, roles }) => {
          const enabledRoutes = await modelSites.listAllEnabledRoutes();
          const model = await pickModelWithCredential(enabledRoutes.map((item) => item.model));
          if (!model) return { kind: "lead" };
          const prompt = buildLeadRoutingPrompt({
            message,
            roles: roles.map((role) => ({ key: role.key, name: role.name })),
          });
          const route = enabledRoutes.find((item) => item.model === model);
          if (!route) return { kind: "lead" };
          const routingToken = await prepareOneShotModelCall({
            taskId: `smart-team-route:${attempt.attemptId}`,
            projectId: attempt.requestId,
            route,
          }).catch(() => null);
          if (!routingToken) return { kind: "lead" };
          const answer = await requestLeadRoutingCompletion({
            modelRelay,
            model,
            prompt,
            apiKey: routingToken,
            fetchImpl: input.platform?.fetch ?? fetch,
            endpoint: modelRelayEndpoint(),
          });
          const parsed = answer ? parseLeadRoute(answer) : null;
          if (!parsed) return { kind: "lead" };
          const known = new Set(roles.map((role) => role.key));
          const roleKeys = parsed.kind === "roles" ? parsed.roleKeys.filter((key) => known.has(key)) : [];
          return roleKeys.length > 0 ? { kind: "roles", roleKeys } : { kind: "lead" };
        },
        resolveModelRoute: async ({ attempt }) => {
          const context = (attempt.workerExecutionContext ?? {}) as {
            roleModelPriorities?: Array<{ roleKey: string; modelRefs: string[] }>;
          } | null;
          const enabledRoutes = await modelSites.listAllEnabledRoutes();
          const available = new Set(enabledRoutes.map((item) => item.model));
          const model = pickRoleModel(
            context?.roleModelPriorities,
            available,
          ) ?? input.smartTeam?.model ?? "";
          const route = enabledRoutes.find((item) => item.model === model);
          if (!route) return null;
          const site = await modelSites.get({ projectId: route.projectId, siteId: route.siteId });
          if (!site) return null;
          return {
            endpoint: modelRelayEndpoint(),
            model: route.model,
            provider: "codex" as const,
            reasoningEffort: "high",
            apiKeyReference: createHash("md5").update(`gateway-model-key-reference\0${attempt.attemptId}`).digest("hex"),
            siteId: route.siteId,
            routeId: route.routeId,
          };
        },
        reserveSlot: async ({ attempt, taskShortId, projectSlug }) => {
          const lease = await supervisorForWorker.prepareTask({
            taskId: smartTeamAttemptTaskId(attempt.attemptId),
            haGroupId: groupForWorker,
            projectSlug,
            taskShortId,
            capabilities: ["command.execute"],
            fencingEpoch: attempt.leaseGeneration,
          });
          return { slotId: lease.slotId, taskPath: lease.taskPath, fencingEpoch: lease.fencingEpoch };
        },
        registerExecutionAssignment: async (assignment) => {
          await executionAssignments.put(assignment as never);
        },
        issueWorkerSession: async ({ taskId, attemptId, projectId, slotId }) => {
          const issued = await issueWorkerSession({ taskId, attemptId, projectId, slotId });
          return { token: issued.token, endpoint: workerRuntime?.gatewayEndpoint ?? workerSessionEndpoint(input) };
        },
        startWorker: async ({ taskId, fencingEpoch, gatewaySession }) => {
          // 与调度器派发路径保持一致：先发布 Worker 会话 Secret 并 apply
          // Deployment，再标记槽位 running，否则 Worker Pod 拿不到新令牌。
          try {
            await workerSupervisor!.startTask({ taskId, fencingEpoch, gatewaySession });
          } catch (error) {
            workerSessions.revoke(gatewaySession.token);
            throw error;
          }
        },
        // Worker 通过 /worker/reports 交回结果；这里读取已落库的终态报告，
        // 让 attempt 的 outcome 来自 Worker 自己，而不是网关推测。
        readWorkerResult: async ({ taskId, slotId }) => {
          // Worker 上报时用的是执行分配里的完整 taskId；去掉前缀会导致查不到报告。
          const stored = await reports.list({ taskId, slotId, limit: 50 }).catch(() => []);
          const report = stored.map((item) => item.report).reverse()
            .find((item) => item.kind === "result");
                  if (!report || report.kind !== "result") return null;
          const output = report.result.output && typeof report.result.output === "object" && !Array.isArray(report.result.output)
            ? report.result.output as Record<string, unknown>
            : {};
          const artifactVersion = typeof output.artifactVersion === "string" ? output.artifactVersion.trim() : "";
          const fingerprint = typeof output.fingerprint === "string" ? output.fingerprint.trim() : "";
          // 没有真实产物位置时不要回落成全 0 摘要冒充“成功”；交给上层按失败处理。
          if (!artifactVersion || !fingerprint) return null;
          // 真实模型输出在 output.appServer；必须回传，否则会话只能显示模板空话。
          // 多轮执行时它是 { turns: [...] } 结构化报告，需要一并带回平台。
          const appServerRaw = output.appServer;
          const appServerOutput = typeof appServerRaw === "string" ? appServerRaw : "";
          const multiTurnTurns = appServerRaw && typeof appServerRaw === "object" && !Array.isArray(appServerRaw)
            ? (appServerRaw as { turns?: unknown }).turns
            : undefined;
          return {
            status: report.result.outcome === "success" ? "succeeded" as const : "failed" as const,
            artifactVersion,
            fingerprint,
            ...(appServerOutput.trim() ? { outputText: appServerOutput } : {}),
            ...(Array.isArray(multiTurnTurns) ? { turns: multiTurnTurns } : {}),
          };
        },
      }));
    }

    return {
      database,
      mountRegistry,
      storageSources: storageSourceStore,
      vault: runtimeVault,
      credentialMasterKey,
      credentials,
      workerSessions,
      workerBootstrapSlots: bootstrapSlots,
      issueSlotSession,
      issueWorkerSession,
      async startWorker({ taskId, fencingEpoch, gatewaySession }) {
        if (!workerSupervisor) throw new Error("worker_runtime_not_configured");
        try {
          await workerSupervisor.startTask({ taskId, fencingEpoch, gatewaySession });
        } catch (error) {
          workerSessions.revoke(gatewaySession.token);
          throw error;
        }
      },
      async registerCredentialAssignment(assignment) {
        await saveTaskCredentialAssignment(database, assignment);
      },
      async registerExecutionAssignment(assignment) {
        return executionAssignments.put(assignment);
      },
      async resolveExecutionAssignment(assignment) {
        return executionAssignments.find(assignment);
      },
      async issueExecutionModelKey({ assignment }) {
        if (!modelRelay || !assignment.projectId || !assignment.taskId) {
          throw gatewayRuntimeError("gateway_execution_model_scope_invalid");
        }
        // 智能团队任务不经过平台 intent 同步，预算需要在这里按任务补登，
        // 否则模型中继会以 gateway_budget_missing 拒绝每一次请求。
        // 预算必须按模型作用域 key 登记：中继用密钥行里的摘要 taskId 查预算，
        // 用明文 taskId 登记会导致每次请求都 gateway_budget_missing。
        await budgetLedger.addBudget({
          taskId: modelScopeDigest(assignment.taskId),
          budgetVersion: 1,
          // 预算按尝试下发值预留；平台未下发时用保守小额度，不再固定 20 美元。
          limitMicroUsd: attemptBudgetMicroUsd(assignment),
        }).catch((error: unknown) => {
          if (!error || typeof error !== "object" || !("code" in error)
            || error.code !== "gateway_budget_version_stale") throw error;
        });
        const frozenModel = assignment.executionSnapshot.model;
        const model = frozenModel && typeof frozenModel === "object" && !Array.isArray(frozenModel)
          ? frozenModel as Record<string, unknown>
          : null;
        const provider = typeof model?.provider === "string" ? model.provider : null;
        const modelId = typeof model?.model === "string" ? model.model : null;
        const siteId = typeof model?.siteId === "string" ? model.siteId : null;
        const routeId = typeof model?.routeId === "string" ? model.routeId : null;
        if (!provider || !modelId || !siteId || !routeId) {
          throw gatewayRuntimeError("gateway_execution_model_scope_invalid");
        }
        const routes = modelRoutes.filter((route) => route.routeId === routeId
          && route.siteId === siteId
          && route.model === modelId
          && (route.provider === provider
            || route.provider === relayProviderForAgentProvider(provider)));
        if (routes.length !== 1) throw gatewayRuntimeError("gateway_execution_model_scope_invalid");
        const route = routes[0]!;
        const companyId = database.getMeta("platform.companyId") ?? input.companyId;
        const gatewayId = database.getMeta("platform.nodeId")
          ?? database.getIdentity()?.nodeId;
        if (!gatewayId) throw gatewayRuntimeError("gateway_execution_model_scope_invalid");
        const key = await issueTaskModelKey({
          taskId: assignment.taskId,
          companyId,
          gatewayId,
          haGroupId: input.platform?.haGroupId ?? input.haGroupId ?? gatewayId,
          nodeId: gatewayId,
          projectId: assignment.projectId,
          siteId,
          routeId,
          routeVersion: route.routeVersion,
          // 模型密钥里的 provider 必须用中继侧命名（openai/anthropic），
          // 否则路由解析按 candidate.provider 匹配时找不到任何候选，请求会 503。
          provider: relayProviderForAgentProvider(route.provider),
          model: route.model,
          expiresWithTask: true,
        }, temporaryModelKeys);
        return key.token;
      },
      reports,
      async resolvePluginScope(worker) {
        const assignment = await credentials.readAssignment(worker.workerSessionId);
        if (!assignment
          || assignment.taskId !== worker.taskId
          || assignment.projectId !== worker.projectId
          || !assignment.pluginPackageId
          || !assignment.pluginVersion
          || !assignment.pluginDigest
          || !assignment.pluginNodeType
          || !assignment.pluginCredentialScopes?.length) return null;
        return {
          pluginId: `${assignment.pluginPackageId}@${assignment.pluginVersion}`,
          taskId: assignment.taskId,
          grantedCredentials: assignment.credentialRequirements.map(({ name }) => name),
          declaredCredentials: assignment.pluginCredentialScopes.map((scope) => scope.name),
          credentialScopes: assignment.pluginCredentialScopes.map((scope) => ({ ...scope })),
        };
      },
      get modelRelay() {
        return modelRelay;
      },
      get modelAliases() {
        return modelRelay
          ? [...new Set(modelRoutes.map((route) => route.model))].sort()
          : [];
      },
      modelSites,
      projectBindings,
      projectBindingSyncStatus: readProjectBindingSyncStatus,
      syncProjectBindings,
      syncTaskIntents,
      refreshModelRouting,
      reportInventory,
      handleModelSiteChanged,
      workerSupervisor,
      workerImageVerifier: createWorkerRuntimeVersionVerifier({
        database,
        getSlot: (slotId) => workerSupervisor?.getSlot(slotId) ?? null,
      }),
      logs,
      logCleanup: logCleanupRuntime,
      logAttemptRecorder,
      scheduler,
      settings,
      platformFetch: input.platform?.fetch ?? fetch,
      get gatewayPrivateKey() {
        if (!devicePrivateKey) throw new Error("gateway_management_identity_unavailable");
        return devicePrivateKey;
      },
      get gatewayPublicKey() {
        if (!devicePublicKey) throw new Error("gateway_management_identity_unavailable");
        return devicePublicKey;
      },
      async flushExecutionReports() {
        return flushExecutionReports({ reports, reporter: platformReporter });
      },
      async readiness() {
        const report = await runReadinessProbe({
          storage: async () => {
            database.pragma("journal_mode");
            return { ok: true };
          },
          worker: async () => {
            if (!storage || !workerSupervisor) return { ok: false, code: "worker_runtime_not_configured" };
            const probe = await storage.probe();
            return probe.ok ? { ok: true } : { ok: false, code: probe.reason };
          },
          ...(input.platform
            ? {
                platform: async () => {
                  if (lastHeartbeatFailure) return { ok: false, code: lastHeartbeatFailure };
                  const heartbeatAt = lastSuccessfulHeartbeatAt;
                  if (!heartbeatAt || Date.now() - heartbeatAt.getTime() > 90_000) {
                    return { ok: false, code: "heartbeat_stale" };
                  }
                  return { ok: true };
                },
              }
            : {}),
        });
        return applyMaintenance(report, await input.maintenance());
      },
      close() {
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        if (projectSyncTimer) clearInterval(projectSyncTimer);
        if (intentPollTimer) clearInterval(intentPollTimer);
      if (smartTeamPollTimer) clearInterval(smartTeamPollTimer);
    if (migrationPollTimer) clearInterval(migrationPollTimer);
        if (migrationPollTimer) clearInterval(migrationPollTimer);
        if (reportFlushTimer) clearInterval(reportFlushTimer);
        database.close();
      },
    };
  } catch (error) {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (projectSyncTimer) clearInterval(projectSyncTimer);
    if (intentPollTimer) clearInterval(intentPollTimer);
    if (migrationPollTimer) clearInterval(migrationPollTimer);
    database.close({ checkpoint: false });
    throw error;
  }
}

function primaryCredentialKey(masterKey: Awaited<ReturnType<typeof loadOrCreateMasterKey>>) {
  return {
    version: 1,
    bytes: Buffer.from(masterKey.bytes),
  };
}

export function createInventorySnapshot(
  database: Awaited<ReturnType<typeof openGatewayDatabase>>,
  projectBindings: ProjectBindingStore,
  modelSites: ModelSiteStore,
  vault: VaultStore,
  hasModelSiteScope: boolean,
  companyId: string,
  credentialKey: CredentialEncryptionKey,
): () => Promise<GatewayInventorySnapshot> {
  return async () => {
    const snapshot = readGatewayManagementSnapshot(database);
    const projects = hasModelSiteScope ? await projectBindings.list() : [];
    const sites = hasModelSiteScope
      ? (await Promise.all(projects.map((project) => modelSites.list({ projectId: project.projectId })))).flat()
      : [];
    const projectScope = new Map(projects.map((project) => [
      project.projectId,
      deriveGatewayPersistenceId("project", project.projectId),
    ]));
    const credentials = (await Promise.all(projects.map(async (project) => {
      const scopeRef = projectScope.get(project.projectId);
      if (!scopeRef) return [];
      const [metadata, usage] = await Promise.all([
        vault.listMetadata({ companyId, projectId: project.projectId }),
        vault.listUsageSummary({ companyId, projectId: project.projectId }),
      ]);
      const byName = new Map(metadata.map((credential) => [credential.name, credential]));
      const usageByName = new Map(usage.map((entry) => [entry.name, entry]));
      return project.credentialRequirements.map((requirement) => {
        const credential = byName.get(requirement.name);
        return {
          projectId: deriveGatewayPersistenceId("project", project.projectId),
          name: requirement.name,
          purpose: requirement.purpose,
          version: credential?.version ?? requirement.revision,
          status: credential
            ? credential.purpose === requirement.purpose ? credential.status : "rotation_required" as const
            : requirement.status,
          scopeRef: credentialScopeHmacFingerprint({
            companyId,
            projectId: project.projectId,
            name: requirement.name,
          }, credentialKey),
          lastUsedAt: usageByName.get(requirement.name)?.lastUsedAt ?? null,
        };
      });
    }))).flat();
    return {
      slots: snapshot.workerSlots.slice(0, 256).flatMap((slot) => {
        const image = slot.imageReference && slot.imageDigest && slot.imageVersionId
          ? {
              imageReference: slot.imageReference,
              imageDigest: slot.imageDigest,
              imageVersionId: slot.imageVersionId,
            }
          : {};
        return [{
        slotId: slot.slotId,
        health: slot.health === "online" ? "healthy" as const
          : slot.health === "degraded" ? "degraded" as const : "offline" as const,
        lifecycle: mapInventoryLifecycle(slot.lifecycle),
        pluginVersionRefs: [],
        agentVersionRef: LOCAL_GATEWAY_AGENT_VERSION,
        ...image,
        }];
      }),
      modelSites: sites.slice(0, 1_000).flatMap((site) => {
        const scopeRef = projectScope.get(site.projectId);
        return scopeRef ? [{
          siteId: site.siteId,
          name: site.name,
          provider: site.provider,
          protocol: site.protocol,
          endpointHost: site.endpointHost,
          modelCount: site.models.length,
          models: site.models.map((model) => model.model),
          credentialVersion: site.credentialVersion,
          health: site.health,
          configVersion: site.configVersion,
          scopeRef,
        }] : [];
      }),
      credentials: credentials.slice(0, 10_000),
    };
  };
}

function mapInventoryLifecycle(
  lifecycle: string,
): "idle" | "busy" | "starting" | "draining" | "blocked" {
  if (lifecycle === "dormant" || lifecycle === "idle") return "idle";
  if (lifecycle === "provisioning" || lifecycle === "assigned"
    || lifecycle === "preparing" || lifecycle === "restarting") return "starting";
  if (lifecycle === "terminating") return "draining";
  if (lifecycle === "blocked" || lifecycle === "maintenance" || lifecycle === "quarantined") return "blocked";
  return "busy";
}

function heartbeatFailureCode(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  const match = message.match(/(?:heartbeat|registration)(?: failed:)?\s*([a-z0-9_]+)$/u);
  return match?.[1] ?? "heartbeat_unavailable";
}

function projectSyncFailureCode(error: unknown): string {
  const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code
    : "";
  return /^[a-z][a-z0-9_]{0,95}$/u.test(code) ? code : "project_sync_failed";
}

function workerSessionEndpoint(input: InitializeGatewayRuntimeInput): string {
  return input.worker?.gatewayEndpoint ?? "http://127.0.0.1:43180";
}

/**
 * 站点型模型路由会被规范化成 relay 协议族（openai/anthropic），而 Worker
 * 执行快照使用 Agent 客户端族（codex/claude/deepseek）。两者一一对应，签发
 * 临时模型 Key 时两种词表都必须能命中同一条冻结路由。
 */
function relayProviderForAgentProvider(provider: string): string {
  if (provider === "codex" || provider === "deepseek") return "openai";
  if (provider === "claude") return "anthropic";
  return provider;
}

function gatewayFailureCode(error: unknown, fallback: string): string {
  return error && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code
    : fallback;
}

function isWorkerBranchPattern(value: string): boolean {
  if (!value || value.length > 191 || value !== value.trim()) return false;
  const concrete = value.replaceAll("*", "x");
  return !/[\u0000-\u001f\u007f\s~^:?*\\[\]]/u.test(concrete)
    && !concrete.startsWith("-")
    && !concrete.startsWith("/")
    && !concrete.endsWith("/")
    && !concrete.startsWith(".")
    && !concrete.endsWith(".")
    && !concrete.includes("..")
    && !concrete.includes("//")
    && !concrete.includes("@{")
    && !concrete.endsWith(".lock");
}

function gatewayRuntimeError(code: string): Error & { code: string } {
  return Object.assign(new Error(code), { code });
}

function scheduleBackgroundFlush(operation: () => void): NodeJS.Timeout {
  const timer = setInterval(operation, 5_000);
  timer.unref();
  return timer;
}

/**
 * 按角色模型优先级选出实际使用的模型：
 * 依次遍历角色（结构顺序即团队定义顺序），每个角色取其 modelRefs 中
 * 第一个有可用路由的模型；全部不可用时返回 null，由调用方回退默认模型。
 */
export function pickRoleModel(
  priorities: ReadonlyArray<{ roleKey: string; modelRefs: readonly string[] }> | undefined,
  available: ReadonlySet<string>,
): string | null {
  for (const role of priorities ?? []) {
    for (const ref of role.modelRefs) {
      if (available.has(ref)) return ref;
    }
  }
  return null;
}
