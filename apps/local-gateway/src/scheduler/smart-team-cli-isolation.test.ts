import { access } from "node:fs/promises";
import { constants } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { createSmartTeamCliExecutor } from "./smart-team-cli-executor";

/**
 * CLI 执行器的子进程隔离。
 *
 * 背景：执行器把 `process.env` 全量透传给子进程，网关自己的模型密钥文件路径、
 * 平台地址、HA Redis 连接串等都会进入 CLI 进程。CLI 是模型驱动的代码执行体，
 * 它只需要模型端点与密钥，不应该看到网关的凭据面。
 */

const SANDBOX_ENV_KEYS = [
  "HUMANTHREAD_GATEWAY_SMART_TEAM_API_KEY_FILE",
  "HUMANTHREAD_GATEWAY_HA_REDIS_URL",
  "HUMANTHREAD_GATEWAY_STORAGE_SECRET",
];

describe("smart team CLI executor environment", () => {
  it("only passes an allowlist of environment variables to the CLI child process", async () => {
    for (const key of SANDBOX_ENV_KEYS) process.env[key] = `secret-${key}`;
    process.env.PATH = process.env.PATH ?? "/usr/bin";
    const captured: NodeJS.ProcessEnv[] = [];
    const executor = createSmartTeamCliExecutor({
      command: "/bin/true",
      model: "deepseek-v4.1-flash",
      baseUrl: "http://127.0.0.1:43180/v1",
      apiKey: "sk-fixture",
      workspaceRoot: "/tmp/humanthread-cli-exec-test",
      spawn: (env) => {
        captured.push(env);
        return { code: 0, stdout: "ok", stderr: "" };
      },
    });
    await executor.execute({
      attempt: {
        attemptId: "a".repeat(32),
        requestId: "b".repeat(32),
        attemptNo: 1,
        leaseGeneration: 1,
        capabilityVersionId: "c".repeat(32),
        executionTarget: "local_gateway",
        objective: "运行一次只读检查",
      },
      workerId: "worker-1",
      leaseGeneration: 2,
    } as never);

    const env = captured[0]!;
    for (const key of SANDBOX_ENV_KEYS) {
      expect(env[key]).toBeUndefined();
    }
    // 只保留运行 CLI 必需的变量。
    expect(env.OPENAI_API_KEY).toBe("sk-fixture");
    expect(env.OPENAI_BASE_URL).toBe("http://127.0.0.1:43180/v1");
    expect(env.PATH ?? env.Path).toBeDefined();
    for (const key of Object.keys(env)) {
      expect([
        "PATH", "Path", "HOME", "CODEX_HOME", "OPENAI_API_KEY", "OPENAI_BASE_URL",
        "OPENAI_MODEL", "LANG", "LC_ALL", "TMPDIR",
      ]).toContain(key);
    }
    for (const key of SANDBOX_ENV_KEYS) delete process.env[key];
  });

  it("reports cli_not_found instead of claiming readiness", async () => {
    const executor = createSmartTeamCliExecutor({
      command: "/definitely/not/a/cli",
      model: "deepseek-v4.1-flash",
      baseUrl: "http://127.0.0.1:43180/v1",
      apiKey: "sk-fixture",
      workspaceRoot: "/tmp/humanthread-cli-exec-test",
    });
    await expect(executor.ready({ attempt: {} as never, workerId: "w" })).resolves.toEqual({
      ok: false,
      reason: "cli_not_found",
    });
    await access("/tmp", constants.F_OK);
  });
});
