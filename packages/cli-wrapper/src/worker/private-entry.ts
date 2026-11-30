import { createGatewayWorkerClient, readGatewayWorkerSessionFile } from "./gateway-client";
import { createWorkerService } from "./worker-service";

export interface PrivateWorkerService {
  start(): Promise<void>;
  stop(): Promise<void>;
}

export type PrivateWorkerTransport =
  | { kind: "pool"; platformUrl: string; poolToken: string }
  | { kind: "gateway"; gatewaySessionFile: string }
  /** 引导令牌模式：长期令牌换短期会话，不依赖会话文件挂载。 */
  | { kind: "gateway_bootstrap"; endpoint: string; bootstrapToken: string };

export interface PrivateWorkerConfig {
  stateDirectory: string;
  transport: PrivateWorkerTransport;
  environment: NodeJS.ProcessEnv;
}

export type PrivateWorkerErrorCode =
  | "private_worker_invalid_config"
  | "private_worker_authentication_required"
  | "private_worker_bootstrap_unauthorized"
  | "private_worker_bootstrap_failed"
  | "private_worker_bootstrap_invalid";

export class PrivateWorkerError extends Error {
  readonly code: PrivateWorkerErrorCode;

  constructor(code: PrivateWorkerErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "PrivateWorkerError";
    this.code = code;
  }
}

function absolutePath(value: string, field: string): string {
  if (!value.startsWith("/")) throw new PrivateWorkerError("private_worker_invalid_config", `${field} 必须是绝对路径`);
  return value;
}

export function resolvePrivateWorkerConfig(environment: NodeJS.ProcessEnv = process.env): PrivateWorkerConfig {
  const stateDirectory = absolutePath(environment.HT_WORKER_STATE_DIR?.trim() || "/var/lib/humanthread", "HT_WORKER_STATE_DIR");
  // 引导令牌模式：长期令牌写在环境变量里，运行时换短期会话。
  // 不再使用 K8s Secret 挂载会话文件，避免集群凭证随签发累积。
  const bootstrapToken = environment.HT_GATEWAY_WORKER_BOOTSTRAP_TOKEN?.trim();
  const bootstrapEndpoint = environment.HT_GATEWAY_WORKER_ENDPOINT?.trim();
  if (bootstrapToken && bootstrapEndpoint) {
    if (!bootstrapToken.startsWith("htboot_")) {
      throw new PrivateWorkerError("private_worker_invalid_config", "HT_GATEWAY_WORKER_BOOTSTRAP_TOKEN 格式无效");
    }
    return {
      stateDirectory,
      transport: {
        kind: "gateway_bootstrap",
        endpoint: bootstrapEndpoint.replace(/\/$/u, ""),
        bootstrapToken,
      },
      environment,
    };
  }
  const gatewaySessionFile = environment.HT_GATEWAY_WORKER_SESSION_FILE?.trim();
  if (gatewaySessionFile) {
    return {
      stateDirectory,
      transport: { kind: "gateway", gatewaySessionFile: absolutePath(gatewaySessionFile, "HT_GATEWAY_WORKER_SESSION_FILE") },
      environment,
    };
  }
  const platformUrl = environment.HT_PLATFORM_URL?.trim();
  if (!platformUrl) throw new PrivateWorkerError("private_worker_invalid_config", "HT_PLATFORM_URL 缺失");
  const poolToken = environment.HT_WORKER_POOL_TOKEN?.trim();
  if (!poolToken) throw new PrivateWorkerError("private_worker_authentication_required", "HT_WORKER_POOL_TOKEN 缺失");
  return { stateDirectory, transport: { kind: "pool", platformUrl, poolToken }, environment };
}

export interface PrivateWorkerDependencies {
  createService(input: {
    platformUrl: string; poolToken: string; stateDirectory: string; environment: NodeJS.ProcessEnv;
    gatewayWorkerClient?: ReturnType<typeof createGatewayWorkerClient>;
  }): PrivateWorkerService;
  readGatewaySession(file: string): Promise<{ endpoint: string; token: string }>;
  /** 用引导令牌换短期会话。 */
  exchangeGatewaySession?(input: { endpoint: string; bootstrapToken: string }): Promise<{ token: string; expiresAt: string }>;
  createGatewayClient(input: { endpoint: string; workerSessionToken: string }): ReturnType<typeof createGatewayWorkerClient>;
  signalTarget?: {
    on(event: "SIGTERM" | "SIGINT", listener: () => void): unknown;
    off(event: "SIGTERM" | "SIGINT", listener: () => void): unknown;
  };
}

const defaults: PrivateWorkerDependencies = {
  createService: (input) => createWorkerService(input),
  readGatewaySession: (file) => readGatewayWorkerSessionFile(file),
  createGatewayClient: (input) => createGatewayWorkerClient(input),
  signalTarget: process,
};

export async function runPrivateWorker(
  config: PrivateWorkerConfig,
  dependencies: PrivateWorkerDependencies = defaults,
): Promise<void> {
  const target = dependencies.signalTarget ?? process;
  let service: PrivateWorkerService;
  if (config.transport.kind === "gateway_bootstrap") {
    const exchange = dependencies.exchangeGatewaySession ?? defaultExchangeGatewaySession;
    const issued = await exchange({
      endpoint: config.transport.endpoint,
      bootstrapToken: config.transport.bootstrapToken,
    });
    const gatewayWorkerClient = dependencies.createGatewayClient({
      endpoint: config.transport.endpoint,
      workerSessionToken: issued.token,
    });
    service = dependencies.createService({
      platformUrl: config.transport.endpoint, poolToken: issued.token, gatewayWorkerClient,
      stateDirectory: config.stateDirectory, environment: config.environment,
    });
  } else if (config.transport.kind === "gateway") {
    const session = await dependencies.readGatewaySession(config.transport.gatewaySessionFile);
    const gatewayWorkerClient = dependencies.createGatewayClient({ endpoint: session.endpoint, workerSessionToken: session.token });
    service = dependencies.createService({
      platformUrl: session.endpoint, poolToken: session.token, gatewayWorkerClient,
      stateDirectory: config.stateDirectory, environment: config.environment,
    });
  } else {
    service = dependencies.createService({
      platformUrl: config.transport.platformUrl, poolToken: config.transport.poolToken,
      stateDirectory: config.stateDirectory, environment: config.environment,
    });
  }
  let stopping = false;
  let finish!: () => void;
  const stopped = new Promise<void>((resolve) => { finish = resolve; });
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    void service.stop().then(() => finish(), () => finish());
  };
  target.on("SIGTERM", shutdown);
  target.on("SIGINT", shutdown);
  try {
    await service.start();
    await stopped;
  } finally {
    target.off("SIGTERM", shutdown);
    target.off("SIGINT", shutdown);
  }
}

export async function main(environment: NodeJS.ProcessEnv = process.env): Promise<void> {
  await runPrivateWorker(resolvePrivateWorkerConfig(environment));
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], "file:").href) {
  main().catch((error) => {
    const code = typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : "private_worker_start_failed";
    process.stderr.write(`${code}: ${error instanceof Error ? error.message : "Worker start failed"}\n`);
    process.exitCode = 1;
  });
}

/** 用引导令牌换短期会话；失败时给出明确原因，不做静默重试。 */
async function defaultExchangeGatewaySession(input: {
  endpoint: string;
  bootstrapToken: string;
}): Promise<{ token: string; expiresAt: string }> {
  const response = await fetch(`${input.endpoint}/worker/session`, {
    method: "POST",
    headers: { authorization: `Bearer ${input.bootstrapToken}`, "content-type": "application/json" },
    body: "{}",
  });
  if (!response.ok) {
    throw new PrivateWorkerError(
      response.status === 401 ? "private_worker_bootstrap_unauthorized" : "private_worker_bootstrap_failed",
      `引导换会话失败：HTTP ${response.status}`,
    );
  }
  const payload = (await response.json()) as { token?: unknown; expiresAt?: unknown };
  if (typeof payload.token !== "string" || !payload.token.startsWith("htws_")
    || typeof payload.expiresAt !== "string") {
    throw new PrivateWorkerError("private_worker_bootstrap_invalid", "引导换会话响应无效");
  }
  return { token: payload.token, expiresAt: payload.expiresAt };
}
