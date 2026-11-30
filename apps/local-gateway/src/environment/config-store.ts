import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const ENVIRONMENT_FILES = ["maven-settings.xml", "npmrc", "pip.conf", "worker.env"] as const;
export type EnvironmentFileName = (typeof ENVIRONMENT_FILES)[number];
export type EnvironmentConfig = Record<EnvironmentFileName, string>;

const MAX_FILE_BYTES = 256 * 1024;

/** L3 环境配置：Maven/npm/pip 文件与普通环境变量，落在共享 PVC，按 Worker 全局注入。 */
export async function readEnvironmentConfig(root: string): Promise<EnvironmentConfig> {
  const entries = await Promise.all(ENVIRONMENT_FILES.map(async (name) => {
    try {
      return [name, await readFile(join(root, name), "utf8")] as const;
    } catch {
      return [name, ""] as const;
    }
  }));
  return Object.fromEntries(entries) as EnvironmentConfig;
}

export async function writeEnvironmentConfig(root: string, input: unknown): Promise<EnvironmentConfig> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("environment_config_invalid");
  }
  const record = input as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!(ENVIRONMENT_FILES as readonly string[]).includes(key)) {
      throw new Error("environment_config_unknown_file");
    }
  }
  const config: EnvironmentConfig = {
    "maven-settings.xml": "",
    npmrc: "",
    "pip.conf": "",
    "worker.env": "",
  };
  for (const name of ENVIRONMENT_FILES) {
    const value = record[name];
    if (value === undefined) continue;
    if (typeof value !== "string") throw new Error("environment_config_invalid_value");
    if (Buffer.byteLength(value, "utf8") > MAX_FILE_BYTES) throw new Error("environment_config_too_large");
    if (value.includes("\u0000")) throw new Error("environment_config_invalid_value");
    config[name] = value;
  }
  try {
    parseWorkerEnv(config["worker.env"]);
  } catch {
    throw new Error("environment_config_invalid_env");
  }
  await mkdir(root, { recursive: true, mode: 0o755 });
  for (const name of ENVIRONMENT_FILES) {
    // 配置文件需要被 Worker（不同 UID）读取；密钥不得写入这里，只能走 Vault。
    await writeFile(join(root, name), config[name], { encoding: "utf8", mode: 0o644 });
  }
  return config;
}

export function parseWorkerEnv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const separator = trimmed.indexOf("=");
    if (separator <= 0) throw new Error("environment_config_invalid_env");
    const key = trimmed.slice(0, separator).trim();
    const value = trimmed.slice(separator + 1).trim();
    if (!/^[A-Z_][A-Z0-9_]{0,63}$/u.test(key) || value.length > 4096) {
      throw new Error("environment_config_invalid_env");
    }
    result[key] = value;
  }
  return result;
}
