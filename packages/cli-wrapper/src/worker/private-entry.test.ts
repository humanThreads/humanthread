import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

vi.mock("./worker-service", () => ({ createWorkerService: vi.fn() }));
vi.mock("./gateway-client", () => ({ createGatewayWorkerClient: vi.fn(), readGatewayWorkerSessionFile: vi.fn() }));
import {
  resolvePrivateWorkerConfig,
  runPrivateWorker,
  type PrivateWorkerDependencies,
  type PrivateWorkerService,
} from "./private-entry";

const environment = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  HT_WORKER_STATE_DIR: "/var/lib/humanthread",
  HT_PLATFORM_URL: "https://platform.example",
  HT_WORKER_POOL_TOKEN: "pool-token",
  ...extra,
});

function dependencies(target: EventEmitter, overrides: Partial<PrivateWorkerDependencies> = {}): PrivateWorkerDependencies & { service: PrivateWorkerService } {
  const service: PrivateWorkerService = { start: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
  return {
    service,
    createService: vi.fn(() => service),
    readGatewaySession: vi.fn(async () => ({ endpoint: "https://gateway.example", token: "gateway-token" })),
    createGatewayClient: vi.fn(() => ({ claimExecution: vi.fn() }) as never),
    signalTarget: target,
    ...overrides,
  };
}

describe("私有 Worker 入口", () => {
  it("从环境解析直连 Pool 与网关会话两种配置", () => {
    const pool = resolvePrivateWorkerConfig(environment());
    expect(pool).toMatchObject({ stateDirectory: "/var/lib/humanthread", transport: { kind: "pool", platformUrl: "https://platform.example", poolToken: "pool-token" } });
    const gateway = resolvePrivateWorkerConfig(environment({ HT_GATEWAY_WORKER_SESSION_FILE: "/run/gateway-session.json" }));
    expect(gateway).toMatchObject({ transport: { kind: "gateway", gatewaySessionFile: "/run/gateway-session.json" } });
    expect(() => resolvePrivateWorkerConfig(environment({ HT_WORKER_POOL_TOKEN: "" }))).toThrow();
    expect(() => resolvePrivateWorkerConfig(environment({ HT_WORKER_STATE_DIR: "relative" }))).toThrow();
  });

  it("直连 Pool 启动 worker-service，并在 SIGTERM 时排空", async () => {
    const target = new EventEmitter();
    const deps = dependencies(target);
    const running = runPrivateWorker(resolvePrivateWorkerConfig(environment()), deps);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(deps.createService).toHaveBeenCalledWith(expect.objectContaining({
      platformUrl: "https://platform.example", poolToken: "pool-token", stateDirectory: "/var/lib/humanthread",
    }));
    expect(deps.service.start).toHaveBeenCalled();
    target.emit("SIGTERM");
    await running;
    expect(deps.service.stop).toHaveBeenCalledTimes(1);
  });

  it("网关模式读取会话文件并创建网关 Worker 客户端", async () => {
    const target = new EventEmitter();
    const deps = dependencies(target);
    const running = runPrivateWorker(resolvePrivateWorkerConfig(environment({ HT_GATEWAY_WORKER_SESSION_FILE: "/run/gateway-session.json" })), deps);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(deps.readGatewaySession).toHaveBeenCalledWith("/run/gateway-session.json");
    expect(deps.createGatewayClient).toHaveBeenCalledWith({ endpoint: "https://gateway.example", workerSessionToken: "gateway-token" });
    expect(deps.createService).toHaveBeenCalledWith(expect.objectContaining({
      platformUrl: "https://gateway.example", poolToken: "gateway-token",
    }));
    target.emit("SIGINT");
    await running;
    expect(deps.service.stop).toHaveBeenCalledTimes(1);
  });
});
