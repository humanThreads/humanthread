import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PROFILES_PATH = fileURLToPath(new URL("./profiles.json", import.meta.url));
const DEFAULT_PROFILE_NAME = "standard-verified";
const EXACT_VERSION_PATTERN = /^\d+\.\d+\.\d+$/u;

function codexError(code, message) {
  return Object.assign(new Error(message), { code });
}

export function readCodexProfiles(path = PROFILES_PATH) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/**
 * Resolves the Codex profile this Worker must run. An unknown profile fails
 * closed: silently falling back to the image baseline would ship a version the
 * deployment did not ask for and could not attribute.
 */
export function resolveCodexProfile(environment = {}, profiles) {
  const entries = Array.isArray(profiles?.profiles) ? profiles.profiles : [];
  const name = environment.HT_WORKER_PROFILE?.trim() || DEFAULT_PROFILE_NAME;
  const profile = entries.find((entry) => entry?.name === name);
  if (!profile) throw codexError("codex_profile_unknown", `Unknown Codex profile: ${name}`);
  const protocolStatus = typeof profile.protocolStatus === "string" ? profile.protocolStatus : "";
  const override = environment.HT_CODEX_VERSION?.trim();
  if (override && protocolStatus !== "experimental") {
    throw codexError(
      "codex_version_override_forbidden",
      `Codex version override is only allowed for experimental profiles: ${name}`,
    );
  }
  const codexVersion = override || String(profile.codexVersion ?? "").trim();
  if (!EXACT_VERSION_PATTERN.test(codexVersion)) {
    throw codexError("codex_profile_invalid", `Codex profile ${name} does not pin an exact version`);
  }
  return {
    name,
    codexVersion,
    npmRegistry: typeof profile.npmRegistry === "string" ? profile.npmRegistry : "",
    protocolStatus,
  };
}

/** Installation root of one pinned Codex version, kept on the Worker PVC. */
export function codexRuntimeDirectory(stateDirectory, version) {
  return join(stateDirectory, "codex-runtime", version);
}

export function codexRuntimeExecutable(stateDirectory, version) {
  return join(codexRuntimeDirectory(stateDirectory, version), "node_modules", ".bin", "codex");
}

async function defaultVerifyCodexRuntime(executable, version) {
  return await new Promise((resolve) => {
    const child = spawn(executable, ["--version"], { stdio: ["ignore", "pipe", "ignore"] });
    let output = "";
    child.stdout?.on("data", (chunk) => { output += String(chunk); });
    // A missing executable or a rejection from the registry is a failure, not
    // a licence to run whatever version the image happens to contain.
    child.once("error", () => resolve(false));
    child.once("exit", (code) => resolve(code === 0 && output.trim() === `codex-cli ${version}`));
  });
}

async function defaultInstallCodexRuntime(input) {
  const staging = `${input.directory}.installing`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  await new Promise((resolve, reject) => {
    const child = spawn("npm", [
      "install",
      "--prefix", staging,
      "--no-audit",
      "--no-fund",
      `--registry=${input.registry}`,
      `@openai/codex@${input.version}`,
      `@openai/codex-linux-x64@npm:@openai/codex@${input.version}-linux-x64`,
    ], { stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolve() : reject(codexError(
      "codex_runtime_install_failed",
      `Codex ${input.version} installation failed with exit code ${code}`,
    )));
  });
  rmSync(input.directory, { recursive: true, force: true });
  renameSync(staging, input.directory);
}

const INSTALL_LOCK_TIMEOUT_MS = 5 * 60 * 1_000;
/** A lock left behind by a killed pod must not block hot updates forever. */
const INSTALL_LOCK_STALE_MS = 30 * 60 * 1_000;

/**
 * Serializes installs of one version across Worker restarts with an exclusive
 * lock file. Stale locks from a killed pod are taken over instead of blocking
 * the Worker startup forever.
 */
async function acquireInstallLock(input) {
  const sleep = input.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = input.now ?? (() => Date.now());
  const timeoutAt = now() + INSTALL_LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      writeFileSync(input.lockPath, String(process.pid), { flag: "wx" });
      return;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const stat = statSync(input.lockPath, { throwIfNoEntry: false });
      const age = stat ? now() - stat.mtimeMs : 0;
      if (age > INSTALL_LOCK_STALE_MS) {
        rmSync(input.lockPath, { force: true });
        continue;
      }
      if (now() > timeoutAt) {
        throw codexError("codex_runtime_lock_timeout", `Codex install lock is held: ${input.lockPath}`);
      }
      await sleep(500);
    }
  }
}

/**
 * L2 Toolchain：网关用 npm 安装到共享 PVC 的 DeepSeek Harness。
 * 返回 bin 目录供 Worker 进程注入 PATH；找不到时回退镜像 baseline。
 */
export function resolveDshToolchain(toolchainRoot) {
  if (!toolchainRoot) return null;
  const roots = [join(toolchainRoot, "deepseek-ai--dsh"), join(toolchainRoot, "deepseek--dsh")];
  for (const root of roots) {
    let versions;
    try {
      versions = readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort((left, right) => right.localeCompare(left));
    } catch {
      continue;
    }
    for (const version of versions) {
      const directory = join(root, version);
      try {
        const manifest = JSON.parse(readFileSync(join(directory, "toolchain.json"), "utf8"));
        const name = String(manifest?.name ?? "");
        if (!(name === "dsh" || name.endsWith("/dsh")) || manifest?.version !== version) continue;
        const binDirectory = join(directory, "node_modules", ".bin");
        const executable = join(binDirectory, "dsh");
        if (!existsSync(executable)) continue;
        return { version, executable, binDirectory, directory, source: "toolchain" };
      } catch {
        continue;
      }
    }
  }
  return null;
}

/**
 * L2 Toolchain：网关用 npm 安装到共享 PVC 的 Codex；优先于平台 Pack 与镜像 baseline。
 */
export function resolveCodexToolchain(toolchainRoot) {
  if (!toolchainRoot) return null;
  const root = join(toolchainRoot, "openai--codex");
  const legacyRoot = join(toolchainRoot, "codex");
  const roots = [root, legacyRoot];
  for (const base of roots) {
    let versions;
    try {
      versions = readdirSync(base, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort((left, right) => right.localeCompare(left));
    } catch {
      continue;
    }
    for (const version of versions) {
      const directory = join(base, version);
      try {
        const manifest = JSON.parse(readFileSync(join(directory, "toolchain.json"), "utf8"));
        const name = String(manifest?.name ?? "");
        if (!(name === "codex" || name.endsWith("/codex")) || manifest?.version !== version) continue;
        const executable = join(directory, "node_modules", ".bin", "codex");
        if (!existsSync(executable)) continue;
        return {
          profile: { name: `toolchain-${version}`, codexVersion: version, npmRegistry: "" },
          executable,
          directory,
          source: "toolchain",
        };
      } catch {
        continue;
      }
    }
  }
  return null;
}

/**
 * 优先使用共享 PVC `/packs/agents/codex/<version>` 上已安装并由平台验签的 Codex 包；
 * 找不到时回退到镜像内置 baseline + PVC 运行时安装。
 */
export function resolveCodexPack(packsRoot) {
  if (!packsRoot) return null;
  const root = join(packsRoot, "agents", "codex");
  let versions;
  try {
    versions = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((left, right) => right.localeCompare(left));
  } catch {
    return null;
  }
  for (const version of versions) {
    const directory = join(root, version);
    try {
      const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"));
      if (manifest?.kind !== "agent" || manifest?.name !== "codex" || manifest?.version !== version) continue;
      if (typeof manifest.entry !== "string" || manifest.entry.startsWith("/") || manifest.entry.split("/").includes("..")) continue;
      const executable = join(directory, manifest.entry);
      if (!existsSync(executable)) continue;
      return {
        profile: { name: `pack-${version}`, codexVersion: version, npmRegistry: "" },
        executable,
        directory,
        source: "pack",
      };
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Makes the pinned Codex version available on the PVC. The first boot of a
 * version installs it under `.install.lock`; every later boot reuses it after
 * verifying the reported version, so bumping a profile does not need a rebuild.
 */
export async function ensureCodexRuntime(input) {
  const profile = resolveCodexProfile(input.environment ?? {}, input.profiles);
  const stateDirectory = input.stateDirectory;
  const directory = codexRuntimeDirectory(stateDirectory, profile.codexVersion);
  const lockPath = `${directory}.install.lock`;
  const ensureDirectory = input.ensureDirectory ?? ((path) => mkdirSync(path, { recursive: true }));
  const install = input.install ?? defaultInstallCodexRuntime;
  const verify = input.verify ?? ((executable, version) => defaultVerifyCodexRuntime(executable, version));
  const executable = codexRuntimeExecutable(stateDirectory, profile.codexVersion);

  await ensureDirectory(dirname(directory));
  if (await verify(executable, profile.codexVersion)) {
    return { profile, executable, directory, source: "pvc" };
  }
  await ensureDirectory(dirname(lockPath));
  // A crashed install must not leave a half-populated runtime: the next boot
  // rebuilds it instead of trusting the leftover directory.
  await acquireInstallLock({ lockPath });
  try {
    // Another replica may have finished the install while this one waited.
    if (await verify(executable, profile.codexVersion)) {
      return { profile, executable, directory, source: "pvc" };
    }
    await install({ directory, version: profile.codexVersion, registry: profile.npmRegistry, lockPath });
    if (!await verify(executable, profile.codexVersion)) {
      throw codexError("codex_runtime_unverified", `Codex ${profile.codexVersion} did not report the pinned version`);
    }
  } finally {
    // The lock never survives a boot: a half-written directory is harmless
    // because every boot re-verifies the reported version before reuse.
    rmSync(lockPath, { force: true });
  }
  return { profile, executable, directory, source: "pvc" };
}

export function codexRuntimeEnvironment(environment, runtime) {
  return {
    ...environment,
    HT_CODEX_PROFILE: runtime.profile.name,
    HT_CODEX_VERSION: runtime.profile.codexVersion,
    HT_CODEX_EXECUTABLE: runtime.executable,
  };
}

/**
 * L3：把网关维护的 Maven/npm/pip 配置注入 Worker 进程。
 * 只读取共享 PVC 上的普通配置文件；密钥必须由 Vault 注入，不在这里保存。
 */
export function applyEnvironmentConfig(environment, configRoot) {
  if (!configRoot) return environment;
  const result = { ...environment };
  const mavenSettings = join(configRoot, "maven-settings.xml");
  if (existsSync(mavenSettings)) {
    const existing = result.MAVEN_ARGS?.trim() ?? "";
    result.MAVEN_ARGS = `${existing} -s ${mavenSettings}`.trim();
  }
  const npmrc = join(configRoot, "npmrc");
  const home = result.HOME?.trim();
  if (existsSync(npmrc) && home) {
    try {
      mkdirSync(home, { recursive: true });
      copyFileSync(npmrc, join(home, ".npmrc"));
    } catch {
      // 配置注入失败不应静默阻断任务；保留原环境让 Worker 报出真实错误。
    }
  }
  const pipConfig = join(configRoot, "pip.conf");
  if (existsSync(pipConfig)) result.PIP_CONFIG_FILE = pipConfig;
  const workerEnv = join(configRoot, "worker.env");
  if (existsSync(workerEnv)) {
    for (const line of readFileSync(workerEnv, "utf8").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const separator = trimmed.indexOf("=");
      if (separator <= 0) continue;
      const key = trimmed.slice(0, separator).trim();
      const value = trimmed.slice(separator + 1).trim();
      if (/^[A-Z_][A-Z0-9_]{0,63}$/u.test(key) && result[key] === undefined) result[key] = value;
    }
  }
  return result;
}

export function validateRuntimeEnvironment(environment) {
  const errors = [];
  const gatewaySessionFile = environment.HT_GATEWAY_WORKER_SESSION_FILE?.trim();
  const bootstrapToken = environment.HT_GATEWAY_WORKER_BOOTSTRAP_TOKEN?.trim();
  const bootstrapEndpoint = environment.HT_GATEWAY_WORKER_ENDPOINT?.trim();
  const poolToken = environment.HT_WORKER_POOL_TOKEN?.trim();
  if (bootstrapToken || bootstrapEndpoint) {
    // 引导令牌模式：长期令牌 + 网关地址，运行时换短期会话。
    if (!bootstrapToken) errors.push("HT_GATEWAY_WORKER_BOOTSTRAP_TOKEN is required");
    else if (!bootstrapToken.startsWith("htboot_")) errors.push("HT_GATEWAY_WORKER_BOOTSTRAP_TOKEN is invalid");
    if (!bootstrapEndpoint) errors.push("HT_GATEWAY_WORKER_ENDPOINT is required");
    if (poolToken) errors.push("Bootstrap mode cannot also receive HT_WORKER_POOL_TOKEN");
  } else if (gatewaySessionFile && poolToken) {
    errors.push("Gateway session mode cannot also receive HT_WORKER_POOL_TOKEN");
  } else if (gatewaySessionFile) {
    if (!gatewaySessionFile.startsWith("/")) errors.push("HT_GATEWAY_WORKER_SESSION_FILE must be absolute");
  } else {
    if (!poolToken) errors.push("HT_WORKER_POOL_TOKEN is required");
    if (!environment.HT_WORKER_POOL_NAME?.trim()) errors.push("HT_WORKER_POOL_NAME is required");
  }
  return errors;
}

export function renderWorkerName(environment) {
  return environment.HT_WORKER_POOL_NAME?.trim() || "linux-worker";
}

export function runtimeWorkerEnvironment(environment) {
  const instanceId = environment.HT_WORKER_INSTANCE_ID?.trim();
  return {
    ...environment,
    ...(instanceId ? { HT_WORKER_INSTANCE_ID: instanceId } : {}),
  };
}

async function main(environment = process.env) {
  const errors = validateRuntimeEnvironment(environment);
  const gatewaySessionFile = environment.HT_GATEWAY_WORKER_SESSION_FILE?.trim();
  const hasBootstrap = Boolean(environment.HT_GATEWAY_WORKER_BOOTSTRAP_TOKEN?.trim());
  if (!gatewaySessionFile && !hasBootstrap && !environment.HT_PLATFORM_URL?.trim()) {
    errors.push("HT_PLATFORM_URL is required");
  }
  if (errors.length > 0) throw Object.assign(new Error(errors.join("; ")), { code: "invalid_arguments" });
  const stateDirectory = environment.HT_WORKER_STATE_DIR?.trim() || "/var/lib/humanthread";
  const runtime = resolveCodexToolchain(environment.HT_CODEX_TOOLCHAIN_ROOT?.trim())
    ?? resolveCodexPack(environment.HT_PACKS_ROOT?.trim())
    ?? await ensureCodexRuntime({
      environment,
      profiles: readCodexProfiles(),
      stateDirectory,
    });
  const privateEntry = environment.HT_WORKER_PRIVATE_ENTRY?.trim()
    || fileURLToPath(new URL("./packages/cli-wrapper/dist/worker/private-entry.js", import.meta.url));
  const baseEnvironment = runtimeWorkerEnvironment(
    applyEnvironmentConfig(environment, environment.HT_ENV_CONFIG_ROOT?.trim()),
  );
  const dsh = resolveDshToolchain(environment.HT_DSH_TOOLCHAIN_ROOT?.trim());
  const childEnvironment = codexRuntimeEnvironment(baseEnvironment, runtime);
  if (dsh) {
    childEnvironment.PATH = `${dsh.binDirectory}:${childEnvironment.PATH ?? ""}`;
    childEnvironment.HT_DSH_VERSION = dsh.version;
    childEnvironment.HT_DSH_EXECUTABLE = dsh.executable;
  }
  // The image starts its own private Worker entry with Node. It never depends
  // on a globally installed `ht` command, and the built CLI stays available
  // only for explicit operator commands.
  const child = spawn(process.execPath, [privateEntry], {
    env: childEnvironment,
    stdio: "inherit",
  });
  // dumb-init signals only this entrypoint. Keep it alive while the CLI drains
  // active assignments; exiting early terminates the whole container tree.
  let stopping = false;
  const forward = (signal) => {
    if (stopping) return;
    stopping = true;
    child.kill(signal);
  };
  const terminate = () => forward("SIGTERM");
  const interrupt = () => forward("SIGINT");
  process.on("SIGTERM", terminate);
  process.on("SIGINT", interrupt);
  try {
    await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => {
        process.exitCode = signal ? 1 : (code ?? 1);
        resolve();
      });
    });
  } finally {
    process.off("SIGTERM", terminate);
    process.off("SIGINT", interrupt);
  }
}

if (import.meta.url === new URL(process.argv[1], "file:").href) {
  main().catch((error) => {
    process.stderr.write(`${error?.code ?? "worker_start_failed"}: ${error?.message ?? "Worker start failed"}\n`);
    process.exitCode = 1;
  });
}
