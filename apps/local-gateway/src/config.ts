import { resolve } from "node:path";

const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const forbiddenEnvironment = new Set([
  "DATABASE_URL",
  "HUMANTHREAD_GATEWAY_BINDING_TOKEN",
  "HUMANTHREAD_GATEWAY_DEVICE_PRIVATE_KEY",
  "REDIS_PASSWORD",
]);

export interface GatewayConfig {
  host: "0.0.0.0";
  port: number;
  platformUrl: string;
  apiBaseUrl: string;
  publicEndpoint: string | null;
  companyRef: string;
  haGroupRef: string;
  bindingTokenRef: string;
  bindingTokenFile: string;
  imageDigest: string;
  dataDir: string;
  /** Central historical log root; the Worker and gateway both write here. */
  logsDir: string;
  /** /logs 不可写时的落盘退路（默认 /data/logs-spool）；null 表示不启用。 */
  logsSpoolDir: string | null;
  installationId: string;
  role: "leader" | "standby";
  modelConfigFile: string | null;
  /** 只用于智能团队切换期：禁止领取/执行旧 Loop 任务。 */
  disableLegacyLoopExecution: boolean;
  workerRuntime: GatewayWorkerRuntimeConfig | null;
  smartTeam: GatewaySmartTeamConfig | null;
}

export interface GatewaySmartTeamConfig {
  cliPath: string;
  model: string;
  baseUrl: string;
  apiKeyFile: string;
  workspaceRoot: string;
  intervalMs: number;
  /** 智能团队执行器：网关内置 CLI，或真实 Kubernetes Worker。 */
  executor: "gateway_cli" | "linux_worker";
  /**
   * 单轮并行执行上限（1–16）。
   * 原实现每轮只跑一条尝试，同一网关的并发恒为 1，「两专家并行」结构上不可能。
   */
  maxConcurrentAttempts: number;
}

export type GatewayWorkerRuntimeConfig =
  | {
      kind: "docker";
      image: string;
      dataRoot: string;
      dataVolume: string;
      gatewayEndpoint: string;
    }
  | {
      kind: "kubernetes";
      image: string;
      dataRoot: string;
      namespace: string;
      dataClaim: string;
      imagePullSecret: string | null;
      /** 历史日志共享 PVC；配置后 Worker 可写挂载 /logs，未配置则不挂。 */
      logsClaim: string | null;
      gatewayEndpoint: string;
    };

export function loadGatewayConfig(
  environment: Record<string, string | undefined> = process.env,
): GatewayConfig {
  for (const [name, value] of Object.entries(environment)) {
    if (value !== undefined && forbiddenEnvironment.has(name)) {
      throw new Error(`Environment variable ${name} is not allowed; use a platform reference or local vault`);
    }
    if (/^HUMANTHREAD_GATEWAY_(?:MODEL_KEY|DATABASE_PASSWORD|PRIVATE_KEY|SECRET)(?:_|$)/u.test(name)) {
      throw new Error(`Environment variable ${name} is not allowed; use a platform reference or local vault`);
    }
  }

  const platformUrl = required(environment, "HUMANTHREAD_GATEWAY_PLATFORM_URL", 2_048);
  const parsedPlatformUrl = parseUrl(platformUrl);
  if (
    parsedPlatformUrl.protocol !== "https:"
    && parsedPlatformUrl.protocol !== "http:"
  ) {
    throw new Error("Gateway platform URL must use HTTP(S)");
  }
  if (parsedPlatformUrl.username || parsedPlatformUrl.password || parsedPlatformUrl.search || parsedPlatformUrl.hash) {
    throw new Error("Gateway platform URL must not contain credentials, query, or fragment");
  }

  const host = environment.HUMANTHREAD_GATEWAY_HOST?.trim() || "0.0.0.0";
  if (host !== "0.0.0.0") throw new Error("Gateway host must be 0.0.0.0");

  const portText = environment.HUMANTHREAD_GATEWAY_PORT?.trim() || "43180";
  if (!/^\d{1,5}$/u.test(portText)) throw new Error("Gateway port is invalid");
  const port = Number(portText);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error("Gateway port is invalid");
  }

  const imageDigest = required(environment, "HUMANTHREAD_GATEWAY_IMAGE_DIGEST", 71);
  if (!digestPattern.test(imageDigest)) {
    throw new Error("Gateway image digest must be a sha256 digest");
  }

  const role = environment.HUMANTHREAD_GATEWAY_ROLE?.trim();
  if (role !== "leader" && role !== "standby") {
    throw new Error("Gateway role must be leader or standby");
  }

  const apiBaseUrl = resolveApiBaseUrl(environment, parsedPlatformUrl);
  const publicEndpoint = resolvePublicEndpoint(environment, port);

  return {
    host,
    port,
    platformUrl,
    apiBaseUrl,
    publicEndpoint,
    companyRef: reference(environment, "HUMANTHREAD_GATEWAY_COMPANY_REF"),
    haGroupRef: reference(environment, "HUMANTHREAD_GATEWAY_HA_GROUP_REF"),
    bindingTokenRef: reference(environment, "HUMANTHREAD_GATEWAY_BINDING_TOKEN_REF", 256),
    bindingTokenFile: protectedBindingTokenPath(environment),
    imageDigest,
    dataDir: resolve(required(environment, "HUMANTHREAD_GATEWAY_DATA_DIR", 4_096)),
    logsDir: logRoot(environment),
    logsSpoolDir: logsSpool(environment),
    installationId: required(environment, "HUMANTHREAD_GATEWAY_INSTALLATION_ID", 191),
    role,
    modelConfigFile: optionalPath(environment, "HUMANTHREAD_GATEWAY_MODEL_CONFIG_FILE"),
    disableLegacyLoopExecution: booleanValue(environment, "HUMANTHREAD_GATEWAY_DISABLE_LEGACY_LOOP", false),
    workerRuntime: workerRuntime(environment),
    smartTeam: smartTeam(environment),
  };
}

function booleanValue(
  environment: Record<string, string | undefined>,
  name: string,
  fallback: boolean,
): boolean {
  const value = environment[name]?.trim().toLowerCase();
  if (!value) return fallback;
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  throw new Error(`Gateway configuration ${name} must be true or false`);
}

function logRoot(environment: Record<string, string | undefined>): string {
  const value = environment.HUMANTHREAD_GATEWAY_LOGS_DIR?.trim() ?? "";
  const root = value === "" ? "/logs" : value;
  if (!root.startsWith("/")) throw new Error("Gateway log root must be absolute");
  return resolve(root);
}

function smartTeam(environment: Record<string, string | undefined>): GatewaySmartTeamConfig | null {
  if (!booleanValue(environment, "HUMANTHREAD_GATEWAY_SMART_TEAM_CLI_ENABLED", false)) return null;
  const cliPath = absolutePath(environment, "HUMANTHREAD_GATEWAY_SMART_TEAM_CLI_PATH");
  const model = required(environment, "HUMANTHREAD_GATEWAY_SMART_TEAM_MODEL", 191);
  const baseUrl = required(environment, "HUMANTHREAD_GATEWAY_SMART_TEAM_BASE_URL", 2_048);
  const parsed = parseUrl(baseUrl);
  if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("Gateway smart-team model base URL is invalid");
  }
  const executor = environment.HUMANTHREAD_GATEWAY_SMART_TEAM_EXECUTOR?.trim() === "linux_worker"
    ? "linux_worker" as const
    : "gateway_cli" as const;
  const intervalText = environment.HUMANTHREAD_GATEWAY_SMART_TEAM_INTERVAL_MS?.trim() || "30000";
  if (!/^\d{1,7}$/u.test(intervalText) || Number(intervalText) < 10_000) throw new Error("Gateway smart-team interval is invalid");
  const concurrencyText = environment.HUMANTHREAD_GATEWAY_SMART_TEAM_MAX_CONCURRENT?.trim() || "2";
  if (!/^\d{1,2}$/u.test(concurrencyText) || Number(concurrencyText) < 1 || Number(concurrencyText) > 16) {
    throw new Error("Gateway smart-team max concurrency is invalid");
  }
  return {
    cliPath,
    model,
    baseUrl,
    apiKeyFile: absolutePath(environment, "HUMANTHREAD_GATEWAY_SMART_TEAM_API_KEY_FILE"),
    workspaceRoot: resolve(environment.HUMANTHREAD_GATEWAY_SMART_TEAM_WORKSPACE_DIR?.trim() || "/var/lib/humanthread-gateway/attempt-workspaces"),
    intervalMs: Number(intervalText),
    executor,
    maxConcurrentAttempts: Number(concurrencyText),
  };
}

function absolutePath(environment: Record<string, string | undefined>, name: string): string {
  const value = required(environment, name, 4_096);
  if (!value.startsWith("/")) throw new Error(`${name} must be absolute`);
  return resolve(value);
}

function workerRuntime(environment: Record<string, string | undefined>): GatewayWorkerRuntimeConfig | null {
  const kind = environment.HUMANTHREAD_GATEWAY_WORKER_RUNTIME?.trim();
  if (!kind) return null;
  if (kind !== "docker" && kind !== "kubernetes") {
    throw new Error("Gateway Worker runtime must be docker or kubernetes");
  }
  const image = required(environment, "HUMANTHREAD_GATEWAY_WORKER_IMAGE", 2_048);
  if (!/^[^\s]+@sha256:[a-f0-9]{64}$/u.test(image)) {
    throw new Error("Gateway worker image must use a pinned sha256 digest");
  }
  const dataRoot = required(environment, "HUMANTHREAD_GATEWAY_WORKER_DATA_ROOT", 4_096);
  if (!dataRoot.startsWith("/")) throw new Error("Gateway Worker data root must be absolute");
  if (kind === "docker") {
    return {
      kind,
      image,
      dataRoot,
      dataVolume: required(environment, "HUMANTHREAD_GATEWAY_WORKER_DATA_VOLUME", 191),
      gatewayEndpoint: workerGatewayEndpoint(environment),
    };
  }
  return {
    kind,
    image,
    dataRoot,
    namespace: required(environment, "HUMANTHREAD_GATEWAY_WORKER_KUBERNETES_NAMESPACE", 191),
    dataClaim: required(environment, "HUMANTHREAD_GATEWAY_WORKER_DATA_CLAIM", 191),
    imagePullSecret: optionalKubernetesName(environment, "HUMANTHREAD_GATEWAY_WORKER_IMAGE_PULL_SECRET"),
    // 历史日志卷：未配置时 Worker 不挂 /logs，日志中心只能读到网关侧落盘的文件。
    logsClaim: optionalKubernetesName(environment, "HUMANTHREAD_GATEWAY_WORKER_LOGS_CLAIM"),
    gatewayEndpoint: workerGatewayEndpoint(environment),
  };
}

/**
 * 日志 spool 目录：默认 /data/logs-spool（与设计文档一致）。
 * 显式设为空字符串或 `off` 表示不启用，便于只读 /data 的部署。
 */
function logsSpool(environment: Record<string, string | undefined>): string | null {
  const raw = environment.HUMANTHREAD_GATEWAY_LOGS_SPOOL_DIR?.trim();
  if (raw === "off") return null;
  return raw || "/data/logs-spool";
}

function optionalKubernetesName(
  environment: Record<string, string | undefined>,
  name: string,
): string | null {
  const value = environment[name]?.trim() ?? "";
  if (!value) return null;
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(value)) {
    throw new Error(`Gateway configuration ${name} is invalid`);
  }
  return value;
}

function workerGatewayEndpoint(environment: Record<string, string | undefined>): string {
  const value = required(environment, "HUMANTHREAD_GATEWAY_WORKER_GATEWAY_ENDPOINT", 2_048);
  const parsed = parseUrl(value);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Gateway Worker endpoint must use HTTP(S)");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("Gateway Worker endpoint must not contain credentials, query, or fragment");
  }
  return parsed.toString().replace(/\/$/u, "");
}

function protectedBindingTokenPath(environment: Record<string, string | undefined>): string {
  const value = required(environment, "HUMANTHREAD_GATEWAY_BINDING_TOKEN_FILE", 4_096);
  if (!value.startsWith("/") || value.split("/").includes("..")) {
    throw new Error("Gateway binding token file path is invalid");
  }
  return value;
}

function resolveApiBaseUrl(environment: Record<string, string | undefined>, platformUrl: URL): string {
  const value = environment.HUMANTHREAD_GATEWAY_PLATFORM_API_URL?.trim() || platformUrl.origin;
  const parsed = parseUrl(value);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Gateway platform API URL must use HTTP(S)");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("Gateway platform API URL must not contain credentials, query, or fragment");
  }
  return parsed.toString().replace(/\/$/u, "");
}

function resolvePublicEndpoint(environment: Record<string, string | undefined>, port: number): string | null {
  const value = environment.HUMANTHREAD_GATEWAY_PUBLIC_ENDPOINT?.trim();
  if (!value) return null;
  const parsed = parseUrl(value);
  if (
    (parsed.protocol !== "https:" && parsed.protocol !== "http:")
    || parsed.username
    || parsed.password
    || parsed.search
    || parsed.hash
    || parsed.pathname !== "/"
    || /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/u.test(parsed.hostname)
  ) {
    throw new Error("Gateway public endpoint must be an absolute non-loopback HTTP(S) origin");
  }
  return parsed.origin;
}

function optionalPath(environment: Record<string, string | undefined>, name: string): string | null {
  const value = environment[name]?.trim();
  if (!value) return null;
  if (value.length > 4_096 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error(`Gateway configuration ${name} is invalid`);
  }
  return resolve(value);
}

function required(environment: Record<string, string | undefined>, name: string, max: number): string {
  const value = environment[name]?.trim() ?? "";
  if (!value || value.length > max || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error(`Gateway configuration ${name} is invalid`);
  }
  return value;
}

function reference(environment: Record<string, string | undefined>, name: string, max = 191): string {
  const value = environment[name]?.trim() ?? "";
  if (!value || value.length > max || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error(/BINDING_TOKEN_REF/u.test(name)
      ? "Gateway binding token reference is invalid"
      : `Gateway configuration ${name} is invalid`);
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u.test(value)) {
    throw new Error(/BINDING_TOKEN_REF/u.test(name)
      ? "Gateway binding token reference is invalid"
      : `Gateway configuration ${name} is invalid`);
  }
  return value;
}

function parseUrl(value: string): URL {
  try {
    return new URL(value);
  } catch {
    throw new Error("Gateway platform URL is invalid");
  }
}
