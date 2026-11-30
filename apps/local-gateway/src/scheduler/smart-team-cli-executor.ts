import { createHash } from "node:crypto";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { spawn } from "node:child_process";

import type { SmartTeamAttemptExecutor } from "./smart-team-attempt-poller";

export interface SmartTeamCliExecutorConfig {
  /** 网关镜像内固定路径，不能由 attempt 指定。 */
  command: string;
  model: string;
  baseUrl: string;
  apiKey: string | (() => Promise<string>);
  workspaceRoot: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  /**
   * 测试注入点：只接收已裁剪的环境变量并返回执行结果。
   * 生产路径不传，走真实子进程。
   */
  spawn?: (env: NodeJS.ProcessEnv, args: readonly string[]) => { code: number; stdout: string; stderr: string };
}

/**
 * 子进程环境白名单。
 *
 * CLI 是模型驱动的代码执行体，不该看到网关自己的凭据面（密钥文件路径、HA Redis
 * 连接串、存储 Secret 等）。这里只保留运行 CLI 必需的变量，模型的端点与密钥
 * 由网关显式注入而不是从 process.env 继承。
 */
const CHILD_ENV_ALLOWLIST: readonly string[] = [
  "PATH", "Path", "HOME", "CODEX_HOME", "OPENAI_API_KEY", "OPENAI_BASE_URL",
  "OPENAI_MODEL", "LANG", "LC_ALL", "TMPDIR",
];

export function buildChildEnvironment(
  overrides: Record<string, string>,
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of CHILD_ENV_ALLOWLIST) {
    if (key in overrides) continue;
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  return { ...env, ...overrides };
}

const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

/**
 * 网关内置 CLI 执行器：每个 attempt 一个隔离工作目录，CLI 只读取网关注入的模型站点凭证。
 * Worker 不再内置 CLI；模型调用发生在网关进程的子进程中。
 */
async function resolveApiKey(source: string | (() => Promise<string>)): Promise<string> {
  return typeof source === "function" ? await source() : source;
}

export function createSmartTeamCliExecutor(config: SmartTeamCliExecutorConfig): SmartTeamAttemptExecutor {
  return {
    async ready() {
      try { await access(config.command, constants.X_OK); } catch { return { ok: false, reason: "cli_not_found" }; }
      const apiKey = await resolveApiKey(config.apiKey);
      if (!config.model.trim() || !config.baseUrl.trim() || !apiKey.trim()) return { ok: false, reason: "model_site_not_configured" };
      return { ok: true };
    },
    async execute({ attempt }) {
      const attemptRoot = `${config.workspaceRoot}/${attempt.attemptId}`;
      await mkdir(attemptRoot, { recursive: true, mode: 0o700 });
      const codexHome = `${attemptRoot}/codex-home`;
      await mkdir(codexHome, { recursive: true, mode: 0o700 });
      await writeFile(`${codexHome}/config.toml`, `model = ${JSON.stringify(config.model)}
model_provider = "gateway"
[model_providers.gateway]
name = "gateway"
base_url = ${JSON.stringify(config.baseUrl)}
env_key = "OPENAI_API_KEY"
wire_api = "responses"
supports_websockets = false
`, { mode: 0o600 });
      const outputPath = `${attemptRoot}/output.txt`;
      const errorPath = `${attemptRoot}/error.txt`;
      const env = buildChildEnvironment({
        HOME: attemptRoot,
        CODEX_HOME: codexHome,
        OPENAI_BASE_URL: config.baseUrl,
        OPENAI_MODEL: config.model,
        OPENAI_API_KEY: await resolveApiKey(config.apiKey),
      });
      const args = ["exec", "--skip-git-repo-check", "--sandbox", "danger-full-access", "--model", config.model, "--cd", attemptRoot, attempt.objective];
      const exit = config.spawn
        ? config.spawn(env, args)
        : await runCli(config.command, args, env, config.timeoutMs ?? 300_000, config.maxOutputBytes ?? MAX_OUTPUT_BYTES);
      await writeFile(outputPath, exit.stdout, { mode: 0o600 });
      await writeFile(errorPath, exit.stderr.slice(0, MAX_OUTPUT_BYTES), { mode: 0o600 });
      const bytes = await readFile(outputPath);
      const fingerprint = createHash("sha256").update(bytes).digest("hex");
      return { artifactVersion: `sha256:${fingerprint}`, fingerprint, status: exit.code === 0 && exit.stdout.trim() ? "succeeded" : "failed", budgetSpentMicroUsd: 0 };
    },
  };
}

function runCli(command: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number, maxBytes: number): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = ""; let stderr = ""; let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    };
    const timer = setTimeout(() => { child.kill("SIGKILL"); finish(124); }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => { if (stdout.length < maxBytes) stdout += chunk.toString("utf8").slice(0, maxBytes - stdout.length); });
    child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < maxBytes) stderr += chunk.toString("utf8").slice(0, maxBytes - stderr.length); });
    child.on("error", () => finish(127));
    child.on("close", (code) => finish(typeof code === "number" ? code : 1));
  });
}
