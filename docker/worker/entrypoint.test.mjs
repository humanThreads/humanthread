import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  applyEnvironmentConfig,
  codexRuntimeDirectory,
  ensureCodexRuntime,
  renderWorkerName,
  resolveCodexPack,
  resolveCodexProfile,
  resolveCodexToolchain,
  resolveDshToolchain,
  runtimeWorkerEnvironment,
  validateRuntimeEnvironment,
} from "./entrypoint.mjs";

test("validates the bootstrap token without inspecting model credentials", () => {
  assert.deepEqual(validateRuntimeEnvironment({ HT_WORKER_POOL_TOKEN: "token", HT_PLATFORM_URL: "https://www.humanthread.cn", HT_WORKER_POOL_NAME: "disaster-gpu" }), []);
  assert.deepEqual(validateRuntimeEnvironment({}), ["HT_WORKER_POOL_TOKEN is required", "HT_WORKER_POOL_NAME is required"]);
});

test("accepts a task-scoped Gateway session file instead of a platform Pool token", () => {
  assert.deepEqual(validateRuntimeEnvironment({
    HT_GATEWAY_WORKER_SESSION_FILE: "/run/humanthread-gateway-session/session.json",
    HT_WORKER_STATE_DIR: "/var/lib/humanthread",
  }), []);
  assert.deepEqual(validateRuntimeEnvironment({
    HT_GATEWAY_WORKER_SESSION_FILE: "/run/humanthread-gateway-session/session.json",
    HT_WORKER_POOL_TOKEN: "fixture-pool-token",
  }), ["Gateway session mode cannot also receive HT_WORKER_POOL_TOKEN"]);
});

test("requires the pool display name so the token and deployment label cannot drift", () => {
  assert.deepEqual(validateRuntimeEnvironment({ HT_WORKER_POOL_TOKEN: "token", HT_PLATFORM_URL: "https://www.humanthread.cn" }), ["HT_WORKER_POOL_NAME is required"]);
});

test("uses the optional pool name as the visible Worker identity", () => {
  assert.equal(renderWorkerName({ HT_WORKER_POOL_NAME: "disaster-gpu" }), "disaster-gpu");
  assert.equal(renderWorkerName({}), "linux-worker");
});

test("does not reuse the Pool display name as a shared Worker session identity", () => {
  assert.equal(runtimeWorkerEnvironment({ HT_WORKER_POOL_NAME: "disaster-gpu" }).HT_WORKER_INSTANCE_ID, undefined);
  assert.equal(runtimeWorkerEnvironment({ HT_WORKER_INSTANCE_ID: "worker-replica-1" }).HT_WORKER_INSTANCE_ID, "worker-replica-1");
});

const profiles = JSON.parse(readFileSync(new URL("./profiles.json", import.meta.url), "utf8"));

test("selects the verified profile by default", () => {
  const profile = resolveCodexProfile({}, profiles);
  assert.equal(profile.name, "standard-verified");
  assert.equal(profile.protocolStatus, "verified");
  assert.match(profile.codexVersion, /^\d+\.\d+\.\d+$/u);
});

test("refuses an unknown profile instead of falling back to the image baseline", () => {
  assert.throws(
    () => resolveCodexProfile({ HT_WORKER_PROFILE: "nope" }, profiles),
    (error) => error.code === "codex_profile_unknown",
  );
});

test("only an experimental profile may override the codex version", () => {
  assert.throws(
    () => resolveCodexProfile({ HT_WORKER_PROFILE: "standard-verified", HT_CODEX_VERSION: "9.9.9" }, profiles),
    (error) => error.code === "codex_version_override_forbidden",
  );
  assert.equal(
    resolveCodexProfile({ HT_WORKER_PROFILE: "experimental-next", HT_CODEX_VERSION: "9.9.9" }, profiles).codexVersion,
    "9.9.9",
  );
});

test("installs the profile version under the Worker state directory and reuses it", async () => {
  const installed = [];
  const verified = [];
  let installedRuntime = false;
  const dependencies = {
    // 首次启动确实没有这个版本的运行时：install 之前 verify 必须为假。
    install: async (input) => { installed.push(input); installedRuntime = true; },
    verify: async (input) => { verified.push(input); return installedRuntime; },
  };
  // 真实临时目录：安装锁就是文件系统语义，用假目录测等于没测。
  const stateDirectory = mkdtempSync(join(tmpdir(), "ht-codex-"));
  const first = await ensureCodexRuntime({ environment: {}, profiles, stateDirectory, ...dependencies });

  assert.equal(first.source, "pvc");
  assert.equal(first.executable, `${codexRuntimeDirectory(stateDirectory, first.profile.codexVersion)}/node_modules/.bin/codex`);
  assert.equal(installed.length, 1);
  assert.equal(installed[0].version, first.profile.codexVersion);
  assert.match(installed[0].registry, /^https?:\/\//u);

  // 已安装且版本核实通过的运行时不再重装：这是热更新的关键，重启不该下载。
  const second = await ensureCodexRuntime({
    environment: {},
    profiles,
    stateDirectory,
    install: async () => { throw new Error("must not reinstall"); },
    verify: async () => true,
  });
  assert.equal(second.executable, first.executable);
});

test("fails closed when the installed runtime does not report the pinned version", async () => {
  await assert.rejects(
    ensureCodexRuntime({
      environment: {},
      profiles,
      stateDirectory: mkdtempSync(join(tmpdir(), "ht-codex-")),
      install: async () => undefined,
      verify: async () => false,
    }),
    (error) => error.code === "codex_runtime_unverified",
  );
});

test("marks runtime entrypoints executable in the Docker image", () => {
  const dockerfile = readFileSync(new URL("./Dockerfile", import.meta.url), "utf8");
  assert.match(dockerfile, /chmod 0755 [^\n]*entrypoint\.sh [^\n]*ht-cli\.js/u);
});

test("keeps the Codex app-server version off the base image and pins DeepSeek baseline", () => {
  const dockerfile = readFileSync(new URL("./Dockerfile", import.meta.url), "utf8");
  assert.match(dockerfile, /ARG CODEX_VERSION=0\.160\.0/u);
  // Codex 属于 L2：由网关 Toolchain 安装，基础镜像不得再内置。
  assert.doesNotMatch(dockerfile, /@openai\/codex@\$\{CODEX_VERSION\}/u);
  assert.doesNotMatch(dockerfile, /codex --version/u);
  assert.doesNotMatch(dockerfile, /@deepseek-ai\/dsh@\$\{DSH_VERSION\}/u);
  assert.doesNotMatch(dockerfile, /dsh --version/u);
});


test("keeps the Codex runtime install root on the Worker state directory", () => {
  const dockerfile = readFileSync(new URL("./Dockerfile", import.meta.url), "utf8");
  // 版本热更新的安装根必须落在 PVC(HT_WORKER_STATE_DIR) 下，否则重启就丢。
  assert.match(dockerfile, /ENV HT_WORKER_STATE_DIR=\/var\/lib\/humanthread/u);
  assert.match(dockerfile, /COPY --chown=humanthread:humanthread docker\/worker\/profiles\.json \.\/profiles\.json/u);
  assert.match(dockerfile, /resolveCodexProfile/u);
});

test("uses the internal Harbor Node base image by default", () => {
  const dockerfile = readFileSync(new URL("./Dockerfile", import.meta.url), "utf8");
  assert.match(dockerfile, /ARG NODE_BASE_IMAGE=hub\.luckydcms\.com\/library\/node:24-bookworm-slim/u);
  assert.match(dockerfile, /FROM \$\{NODE_BASE_IMAGE\} AS build/u);
  assert.match(dockerfile, /FROM \$\{NODE_BASE_IMAGE\} AS runtime/u);
});

test("normalizes the verified UnityCI editor path and fails an empty disaster runtime", () => {
  const dockerfile = readFileSync(new URL("./disaster.Dockerfile", import.meta.url), "utf8");
  assert.match(dockerfile, /libgdk-pixbuf-2\.0-0 libglib2\.0-0 [^\n]*libgtk-3-0 [^\n]*libxcursor1/u);
  assert.match(dockerfile, /COPY --from=unity \/opt\/unity \/opt\/Unity/u);
  assert.match(dockerfile, /RUN test -x \/opt\/Unity\/Editor\/Unity/u);
  assert.match(dockerfile, /ENV UNITY_HOME=\/opt\/Unity PATH=\/opt\/Unity\/Editor:\$PATH/u);
});

test("resolveCodexPack prefers the newest verified Codex pack on the shared PVC", async () => {
  const root = mkdtempSync(join(tmpdir(), "humanthread-codex-pack-"));
  try {
    const manifest = { schemaVersion: 2, kind: "agent", name: "codex", version: "0.161.0", entry: "bin/codex" };
    mkdirSync(join(root, "agents", "codex", "0.161.0", "bin"), { recursive: true });
    writeFileSync(join(root, "agents", "codex", "0.161.0", "manifest.json"), JSON.stringify(manifest));
    writeFileSync(join(root, "agents", "codex", "0.161.0", "bin", "codex"), "#!/bin/sh\n");
    const resolved = resolveCodexPack(root);
    assert.equal(resolved?.source, "pack");
    assert.equal(resolved?.profile.codexVersion, "0.161.0");
    assert.equal(resolved?.executable, join(root, "agents", "codex", "0.161.0", "bin", "codex"));
    assert.equal(resolveCodexPack(join(root, "absent")), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveCodexToolchain prefers the newest gateway-installed npm toolchain", async () => {
  const root = mkdtempSync(join(tmpdir(), "humanthread-codex-toolchain-"));
  try {
    const target = join(root, "codex", "0.161.0");
    mkdirSync(join(target, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(target, "toolchain.json"), JSON.stringify({ name: "codex", version: "0.161.0" }));
    writeFileSync(join(target, "node_modules", ".bin", "codex"), "#!/bin/sh\n");
    const resolved = resolveCodexToolchain(root);
    assert.equal(resolved?.source, "toolchain");
    assert.equal(resolved?.profile.codexVersion, "0.161.0");
    assert.equal(resolveCodexToolchain(join(root, "absent")), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("applyEnvironmentConfig injects Maven, npm and pip settings from the shared PVC", async () => {
  const root = mkdtempSync(join(tmpdir(), "humanthread-env-config-"));
  const home = join(root, "home");
  try {
    writeFileSync(join(root, "maven-settings.xml"), "<settings/>");
    writeFileSync(join(root, "npmrc"), "registry=https://registry.npmjs.org/");
    writeFileSync(join(root, "pip.conf"), "[global]");
    writeFileSync(join(root, "worker.env"), "MAVEN_OPTS=-Xmx1g\nKEEP=from-file\n");
    const environment = applyEnvironmentConfig({ HOME: home, KEEP: "from-env" }, root);
    assert.equal(environment.MAVEN_ARGS, "-s " + join(root, "maven-settings.xml"));
    assert.equal(environment.PIP_CONFIG_FILE, join(root, "pip.conf"));
    assert.equal(environment.MAVEN_OPTS, "-Xmx1g");
    assert.equal(environment.KEEP, "from-env");
    assert.equal(readFileSync(join(home, ".npmrc"), "utf8"), "registry=https://registry.npmjs.org/");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveDshToolchain finds the newest gateway-installed DeepSeek Harness", async () => {
  const root = mkdtempSync(join(tmpdir(), "humanthread-dsh-toolchain-"));
  try {
    const target = join(root, "deepseek--dsh", "0.2.1-rc.2");
    mkdirSync(join(target, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(target, "toolchain.json"), JSON.stringify({ name: "@deepseek-ai/dsh", version: "0.2.1-rc.2" }));
    writeFileSync(join(target, "node_modules", ".bin", "dsh"), "#!/bin/sh\n");
    const resolved = resolveDshToolchain(root);
    assert.equal(resolved?.version, "0.2.1-rc.2");
    assert.equal(resolved?.binDirectory, join(target, "node_modules", ".bin"));
    assert.equal(resolveDshToolchain(join(root, "absent")), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
