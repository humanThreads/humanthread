import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readlink, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { test } from "node:test";

const installerPath = new URL("./install.sh", import.meta.url).pathname;
const installer = await readFile(installerPath, "utf8");
// 注释里的设计说明不属于可执行语义，Docker 负例只针对实际执行的 shell 代码。
const installerCode = installer.replace(/^\s*#.*$/gmu, "");

function readyProbeResults() {
  return {
    schemaVersion: 1,
    steps: {
      bind: { status: "passed", evidence: { registrationId: "registration-fixture" } },
      environment: {
        status: "passed",
        evidence: { cpuCores: 8, memoryMiB: 16384, freeDiskBytes: 50_000_000_000, port: 43180 },
        checks: {
          cpu: { ok: true },
          memory: { ok: true },
          disk: { ok: true },
          port: { ok: true },
          clock: { ok: true, source: "chrony" },
        },
      },
      "state-storage": { status: "passed", evidence: { backend: "local" } },
      "worker-mounts": { status: "passed", evidence: { dataRoot: "/data" } },
      "capacity-slots": { status: "passed", evidence: { residentSlots: 2 } },
      "model-credentials": { status: "passed", evidence: { sites: ["model-site-fixture"] } },
      probes: {
        status: "passed",
        evidence: { checkedAt: "2026-11-04T00:00:00.000Z" },
        results: {
          platform: { ok: true },
          worker: { ok: true },
          model: { ok: true },
          storage: { ok: true },
        },
      },
    },
  };
}

test("installs the gateway as a native systemd service without any Docker dependency", () => {
  assert.doesNotMatch(installerCode, /docker\.sock/u);
  assert.doesNotMatch(installerCode, /docker run/u);
  assert.doesNotMatch(installerCode, /docker load/u);
  assert.doesNotMatch(installerCode, /docker-archive/u);
  assert.doesNotMatch(installerCode, /skopeo copy/u);
  assert.match(installer, /--release-bundle/u);
  assert.match(installer, /--release-digest/u);
  assert.match(installer, /--probes/u);
  assert.match(installer, /\/opt\/humanthread-gateway/u);
  assert.match(installer, /ExecStart=\$NODE_BIN \$OPT_ROOT\/current\/dist\/index\.js/u);
  assert.match(installer, /SERVICE_NAME="humanthread-gateway\.service"/u);
  assert.match(installer, /systemctl enable --now "\$SERVICE_NAME"/u);
  assert.match(installer, /systemctl daemon-reload/u);
  assert.match(installer, /useradd --system/u);
  assert.match(installer, /\/usr\/sbin\/nologin/u);
});

test("verifies the release digest, signature and archive layout before changing the host", () => {
  assert.match(installer, /release_digest_mismatch/u);
  assert.match(installer, /release_bundle_layout_invalid/u);
  assert.match(installer, /release_bundle_unreadable/u);
  assert.match(installer, /sha256_of "\$RELEASE_BUNDLE"/u);
  assert.match(installer, /cosign verify-blob/u);
  assert.match(installer, /notation verify/u);
  assert.match(installer, /missing_dependency_signature_verifier/u);
  assert.match(installer, /release_signature_verification_failed/u);
  assert.match(installer, /release_signature_missing/u);
  assert.match(installer, /tar -tzf/u);
  assert.ok(
    installer.indexOf("release_digest_mismatch") < installer.indexOf("systemctl daemon-reload"),
  );
  assert.ok(
    installer.indexOf("cosign verify-blob") < installer.indexOf("systemctl daemon-reload"),
  );
});

test("reads the one-time token only from stdin and never puts it in argv or the environment", () => {
  assert.match(installer, /IFS= read -r BINDING_TOKEN/u);
  assert.match(installer, /binding_token_required_on_stdin/u);
  assert.match(installer, /binding_token_missing/u);
  assert.match(installer, /binding_token_invalid/u);
  assert.match(installer, /RUN_INPUT_DIR="\$\{PREFIX\}\/run\/humanthread-gateway-input"/u);
  assert.match(installer, /TOKEN_FILE="\$\{RUN_INPUT_DIR\}\/binding-token"/u);
  assert.match(installer, /chmod 0600/u);
  assert.match(installer, /HUMANTHREAD_GATEWAY_BINDING_TOKEN_FILE=\$\{TOKEN_FILE\}/u);
  assert.match(installer, /HUMANTHREAD_GATEWAY_BINDING_TOKEN_REF=stdin/u);
  assert.match(installer, /--binding-token-stdin/u);
  assert.match(installer, /binding_token_ref_not_supported/u);
  assert.match(installer, /binding_token_in_arguments/u);
  assert.doesNotMatch(installer, /--binding-token(?:[ =]|$)/u);
  assert.doesNotMatch(installer, /HUMANTHREAD_GATEWAY_BINDING_TOKEN=\$/u);
  assert.match(installer, /ReadOnlyPaths=\$RUN_INPUT_DIR/u);
});

test("hardens the systemd unit for a native Node.js process", () => {
  assert.match(installer, /Restart=always/u);
  assert.match(installer, /NoNewPrivileges=true/u);
  assert.match(installer, /ProtectSystem=strict/u);
  assert.match(installer, /ReadWritePaths=\$DATA_DIR/u);
  assert.match(installer, /PrivateTmp=true/u);
  assert.match(installer, /PrivateDevices=true/u);
  assert.match(installer, /CapabilityBoundingSet=/u);
  assert.match(installer, /UMask=0077/u);
  assert.match(installer, /User=\$SERVICE_USER/u);
  assert.match(installer, /Group=\$SERVICE_GROUP/u);
  assert.match(installer, /EnvironmentFile=\$ENV_FILE/u);
  assert.match(installer, /RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6/u);
});

test("calls the eight-step readiness gate before enabling or starting the service", () => {
  assert.match(installer, /onboard-gate\.mjs/u);
  assert.match(installer, /--input "\$PROBES_FILE"/u);
  assert.match(installer, /gateway_not_ready/u);
  assert.ok(
    installer.indexOf("onboard-gate.mjs") < installer.indexOf("systemctl enable --now"),
  );
  assert.match(installer, /--dry-run/u);
  assert.match(installer, /--prefix/u);
});

test("creates private state, configuration and runtime-input directories", () => {
  assert.match(installer, /chmod 0700 "\$CONFIG_DIR"/u);
  assert.match(installer, /chmod 0700 "\$DATA_DIR"/u);
  assert.match(installer, /chmod 0700 "\$RUN_INPUT_DIR"/u);
  assert.match(installer, /chmod 0600 "\$temporary"/u);
  assert.doesNotMatch(installer, /\beval\b/u);
});

test("rejects a digest that does not match the release bundle before changing the host", async () => {
  const root = await mkdtemp(join(tmpdir(), "humanthread-linux-installer-digest-"));
  try {
    const fixture = await installFixture(root);
    const bundle = await makeReleaseBundle(root);
    const result = await runInstaller(root, fixture.bin, [
      ...baseArguments(root, bundle.bundle, `sha256:${"a".repeat(64)}`, fixture.probesPath),
    ], { stdin: fixture.token });
    assert.equal(result.code, 2);
    assert.equal(result.stderr, "release_digest_mismatch\n");
    assert.equal(await readFile(join(fixture.markers, "id.log"), "utf8").catch(() => null), null);
    assert.equal(await pathExists(join(root, "host")), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("fails closed when signature verification is required but no verifier is installed", async () => {
  const root = await mkdtemp(join(tmpdir(), "humanthread-linux-installer-signature-"));
  try {
    const fixture = await installFixture(root);
    const bundle = await makeReleaseBundle(root);
    const signature = join(root, "release.sig");
    await writeFile(signature, "signature-fixture\n", "utf8");
    const result = await runInstaller(root, fixture.bin, [
      ...baseArguments(root, bundle.bundle, bundle.digest, fixture.probesPath),
      "--signature-required",
      "--signature-file", signature,
    ], { stdin: fixture.token });
    assert.equal(result.code, 2);
    assert.equal(result.stderr, "missing_dependency_signature_verifier\n");
    assert.equal(await readFile(join(fixture.markers, "id.log"), "utf8").catch(() => null), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("fails closed when cosign rejects the release bundle", async () => {
  const root = await mkdtemp(join(tmpdir(), "humanthread-linux-installer-cosign-"));
  try {
    const fixture = await installFixture(root, { cosignExitCode: 1 });
    const bundle = await makeReleaseBundle(root);
    const signature = join(root, "release.sig");
    await writeFile(signature, "signature-fixture\n", "utf8");
    const result = await runInstaller(root, fixture.bin, [
      ...baseArguments(root, bundle.bundle, bundle.digest, fixture.probesPath),
      "--signature-file", signature,
    ], { stdin: fixture.token });
    assert.equal(result.code, 2);
    assert.equal(result.stderr, "release_signature_verification_failed\n");
    assert.equal(await readFile(join(fixture.markers, "id.log"), "utf8").catch(() => null), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("refuses to install when the readiness gate is not ready and changes nothing", async () => {
  const root = await mkdtemp(join(tmpdir(), "humanthread-linux-installer-gate-"));
  try {
    const fixture = await installFixture(root);
    const bundle = await makeReleaseBundle(root);
    const probes = readyProbeResults();
    probes.steps.probes.results.worker = { ok: false, code: "worker_unavailable" };
    const probesPath = join(root, "failing-probes.json");
    await writeFile(probesPath, `${JSON.stringify(probes)}\n`, "utf8");
    const result = await runInstaller(root, fixture.bin, [
      ...baseArguments(root, bundle.bundle, bundle.digest, probesPath),
    ], { stdin: fixture.token });
    assert.equal(result.code, 3);
    assert.match(result.stderr, /gateway_not_ready/u);
    assert.match(result.stdout + result.stderr, /worker_unavailable/u);
    assert.equal(await pathExists(join(root, "host")), false);
    assert.equal(await readFile(join(fixture.markers, "systemctl.log"), "utf8").catch(() => null), null);
    assert.equal(await readFile(join(fixture.markers, "useradd.log"), "utf8").catch(() => null), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("installs the release, writes a 0600 env file and starts the native service", async () => {
  const root = await mkdtemp(join(tmpdir(), "humanthread-linux-installer-success-"));
  try {
    const fixture = await installFixture(root);
    const bundle = await makeReleaseBundle(root);
    const result = await runInstaller(root, fixture.bin, [
      ...baseArguments(root, bundle.bundle, bundle.digest, fixture.probesPath),
    ], { stdin: fixture.token });

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /humanthread_gateway_linux_ready service=humanthread-gateway/u);
    assert.match(result.stdout, /release_signature=skipped/u);
    assert.doesNotMatch(result.stdout, new RegExp(fixture.token, "u"));
    assert.doesNotMatch(result.stderr, new RegExp(fixture.token, "u"));

    const host = join(root, "host");
    const envFile = join(host, "etc/humanthread-gateway/gateway.env");
    const tokenFile = join(host, "run/humanthread-gateway-input/binding-token");
    const unitFile = join(host, "etc/systemd/system/humanthread-gateway.service");
    const releaseDir = join(host, "opt/humanthread-gateway/releases", bundle.digest.slice("sha256:".length));

    assert.equal(await modeOf(envFile), 0o600);
    const env = await readFile(envFile, "utf8");
    assert.match(env, new RegExp(`HUMANTHREAD_GATEWAY_BINDING_TOKEN_FILE=${escapeRegExp(tokenFile)}`, "u"));
    assert.match(env, /HUMANTHREAD_GATEWAY_BINDING_TOKEN_REF=stdin/u);
    assert.match(env, /HUMANTHREAD_GATEWAY_IMAGE_DIGEST=sha256:[0-9a-f]{64}/u);
    assert.doesNotMatch(env, /HUMANTHREAD_GATEWAY_BINDING_TOKEN=/u);
    assert.doesNotMatch(env, new RegExp(fixture.token, "u"));

    assert.equal(await modeOf(tokenFile), 0o600);
    assert.equal(await readFile(tokenFile, "utf8"), `${fixture.token}\n`);
    assert.equal(await modeOf(join(host, "etc/humanthread-gateway")), 0o700);
    assert.equal(await modeOf(join(host, "var/lib/humanthread-gateway")), 0o700);

    const unit = await readFile(unitFile, "utf8");
    assert.match(unit, /Restart=always/u);
    assert.match(unit, /NoNewPrivileges=true/u);
    assert.match(unit, /ProtectSystem=strict/u);
    assert.match(unit, new RegExp(`ReadWritePaths=${escapeRegExp(join(host, "var/lib/humanthread-gateway"))}`, "u"));
    assert.match(unit, new RegExp(`ReadOnlyPaths=${escapeRegExp(join(host, "run/humanthread-gateway-input"))}`, "u"));
    assert.match(unit, new RegExp(`EnvironmentFile=${escapeRegExp(envFile)}`, "u"));
    assert.match(unit, new RegExp(`ExecStart=\\S+ ${escapeRegExp(join(host, "opt/humanthread-gateway/current/dist/index.js"))}`, "u"));
    assert.match(unit, /User=humanthread-gateway/u);
    assert.doesNotMatch(unit, /docker/u);

    assert.equal(await pathExists(join(releaseDir, "dist/index.js")), true);
    assert.equal(await pathExists(join(releaseDir, "package.json")), true);
    assert.equal(await readlink(join(host, "opt/humanthread-gateway/current")), `releases/${bundle.digest.slice("sha256:".length)}`);

    const systemctl = await readFile(join(fixture.markers, "systemctl.log"), "utf8");
    const calls = systemctl.trim().split("\n");
    assert.ok(calls.includes("daemon-reload"));
    assert.ok(calls.includes("enable --now humanthread-gateway.service"));
    assert.ok(calls.indexOf("daemon-reload") < calls.indexOf("enable --now humanthread-gateway.service"));
    assert.match(systemctl, /is-active --quiet humanthread-gateway\.service/u);

    for (const file of ["node-args.log", "node-env.log", "systemctl.log", "useradd.log", "chown.log"]) {
      const content = await readFile(join(fixture.markers, file), "utf8").catch(() => "");
      assert.doesNotMatch(content, new RegExp(fixture.token, "u"), `${file} must not contain the binding token`);
    }
    assert.equal(await readFile(join(host, "var/lib/humanthread-gateway/onboarding/onboard-gate.json"), "utf8").then((text) => JSON.parse(text).code), "gateway_ready");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("supports a dry run that reports the plan without touching the host", async () => {
  const root = await mkdtemp(join(tmpdir(), "humanthread-linux-installer-dry-run-"));
  try {
    const fixture = await installFixture(root);
    const bundle = await makeReleaseBundle(root);
    const result = await runInstaller(root, fixture.bin, [
      ...baseArguments(root, bundle.bundle, bundle.digest, fixture.probesPath),
      "--dry-run",
    ], { stdin: fixture.token });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /dry_run=true/u);
    assert.match(result.stdout, /readiness_gate=gateway_ready/u);
    assert.match(result.stdout, /host_changes=none/u);
    assert.doesNotMatch(result.stdout, new RegExp(fixture.token, "u"));
    assert.equal(await pathExists(join(root, "host")), false);
    assert.equal(await readFile(join(fixture.markers, "systemctl.log"), "utf8").catch(() => null), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reports a missing option value as a clean argument error", async () => {
  const root = await mkdtemp(join(tmpdir(), "humanthread-linux-installer-missing-argument-"));
  try {
    const fixture = await installFixture(root);
    const result = await runInstaller(root, fixture.bin, ["--platform-url"], { stdin: fixture.token });
    assert.equal(result.code, 2);
    assert.equal(result.stderr, "missing_argument_platform_url\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects an empty token delivered on stdin", async () => {
  const root = await mkdtemp(join(tmpdir(), "humanthread-linux-installer-token-"));
  try {
    const fixture = await installFixture(root);
    const bundle = await makeReleaseBundle(root);
    const result = await runInstaller(root, fixture.bin, [
      ...baseArguments(root, bundle.bundle, bundle.digest, fixture.probesPath),
    ], { stdin: "" });
    assert.equal(result.code, 2);
    assert.equal(result.stderr, "binding_token_missing\n");
    assert.equal(await pathExists(join(root, "host")), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("refuses tokens passed on the command line", async () => {
  const root = await mkdtemp(join(tmpdir(), "humanthread-linux-installer-token-argv-"));
  try {
    const fixture = await installFixture(root);
    const bundle = await makeReleaseBundle(root);
    const result = await runInstaller(root, fixture.bin, [
      ...baseArguments(root, bundle.bundle, bundle.digest, fixture.probesPath),
      "--binding-token", fixture.token,
    ], { stdin: "ignored" });
    assert.equal(result.code, 2);
    assert.equal(result.stderr, "unknown_argument\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects the deprecated --binding-token-ref argument without echoing the token", async () => {
  const root = await mkdtemp(join(tmpdir(), "humanthread-linux-installer-token-ref-"));
  try {
    const fixture = await installFixture(root);
    const bundle = await makeReleaseBundle(root);
    const result = await runInstaller(root, fixture.bin, [
      ...baseArguments(root, bundle.bundle, bundle.digest, fixture.probesPath),
      "--binding-token-ref", fixture.token,
    ], { stdin: "ignored" });
    assert.equal(result.code, 2);
    assert.match(result.stderr, /binding_token_ref_not_supported/u);
    assert.doesNotMatch(result.stderr, new RegExp(fixture.token, "u"));
    assert.doesNotMatch(result.stdout, new RegExp(fixture.token, "u"));
    assert.equal(await pathExists(join(root, "host")), false);
    assert.equal(await readFile(join(fixture.markers, "id.log"), "utf8").catch(() => null), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("fails closed when the binding token is smuggled through another argument value", async () => {
  const root = await mkdtemp(join(tmpdir(), "humanthread-linux-installer-token-smuggled-"));
  try {
    const fixture = await installFixture(root);
    const bundle = await makeReleaseBundle(root);
    const result = await runInstaller(root, fixture.bin, [
      ...baseArguments(root, bundle.bundle, bundle.digest, fixture.probesPath),
      "--company-ref", fixture.token,
    ], { stdin: fixture.token });
    assert.equal(result.code, 2);
    assert.equal(result.stderr, "binding_token_in_arguments\n");
    assert.doesNotMatch(result.stdout, new RegExp(fixture.token, "u"));
    assert.equal(await pathExists(join(root, "host")), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects unsupported Node.js versions, occupied ports and unsynchronized clocks", async () => {
  const root = await mkdtemp(join(tmpdir(), "humanthread-linux-installer-dependencies-"));
  try {
    {
      const fixture = await installFixture(root, { nodeVersion: "v22.0.0" });
      const bundle = await makeReleaseBundle(root);
      const result = await runInstaller(root, fixture.bin, [
        ...baseArguments(root, bundle.bundle, bundle.digest, fixture.probesPath),
      ], { stdin: fixture.token });
      assert.equal(result.code, 2);
      assert.equal(result.stderr, "unsupported_node_version\n");
    }
    {
      const fixture = await installFixture(root, { clockValue: "no" });
      const bundle = await makeReleaseBundle(root);
      const result = await runInstaller(root, fixture.bin, [
        ...baseArguments(root, bundle.bundle, bundle.digest, fixture.probesPath),
      ], { stdin: fixture.token });
      assert.equal(result.code, 2);
      assert.equal(result.stderr, "clock_not_synchronized\n");
    }
    {
      const fixture = await installFixture(root);
      const bundle = await makeReleaseBundle(root);
      const server = createServer();
      const port = await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve(server.address().port));
      });
      try {
        const result = await runInstaller(root, fixture.bin, [
          ...baseArguments(root, bundle.bundle, bundle.digest, fixture.probesPath, port),
        ], { stdin: fixture.token });
        assert.equal(result.code, 2);
        assert.equal(result.stderr, "port_unavailable\n");
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function installFixture(root, options = {}) {
  const bin = join(root, "bin");
  const markers = join(root, "markers");
  await mkdir(bin, { recursive: true });
  await mkdir(markers, { recursive: true });
  const writeExecutable = async (name, lines) => {
    const path = join(bin, name);
    await writeFile(path, `${lines.join("\n")}\n`, "utf8");
    await chmod(path, 0o755);
    return path;
  };

  await writeExecutable("id", [
    "#!/bin/sh",
    `printf '%s\\n' "$*" >> '${markers}/id.log'`,
    'case "$*" in',
    '  "-u") printf "0\\n"; exit 0 ;;',
    `  "-u humanthread-gateway") [ -f '${markers}/user-exists' ] && exit 0; exit 1 ;;`,
    "  *) exit 0 ;;",
    "esac",
  ]);
  await writeExecutable("getent", ["#!/bin/sh", "exit 1"]);
  await writeExecutable("groupadd", [
    "#!/bin/sh",
    `printf '%s\\n' "$*" >> '${markers}/groupadd.log'`,
    "exit 0",
  ]);
  await writeExecutable("useradd", [
    "#!/bin/sh",
    `touch '${markers}/user-exists'`,
    `printf '%s\\n' "$*" >> '${markers}/useradd.log'`,
    "exit 0",
  ]);
  await writeExecutable("chown", [
    "#!/bin/sh",
    `printf '%s\\n' "$*" >> '${markers}/chown.log'`,
    "exit 0",
  ]);
  await writeExecutable("systemctl", [
    "#!/bin/sh",
    `printf '%s\\n' "$*" >> '${markers}/systemctl.log'`,
    'case "$1" in',
    "  is-active) exit 0 ;;",
    "esac",
    "exit 0",
  ]);
  await writeExecutable("systemd-analyze", ["#!/bin/sh", "exit 0"]);
  await writeExecutable("timedatectl", [
    "#!/bin/sh",
    `printf '%s\\n' '${options.clockValue ?? "yes"}'`,
  ]);
  await writeExecutable("node", [
    "#!/bin/sh",
    `if [ "$1" = "--version" ]; then printf '%s\\n' '${options.nodeVersion ?? "v24.13.1"}'; exit 0; fi`,
    `printf '%s\\n' "ARGS:$*" >> '${markers}/node-args.log'`,
    `env | sort >> '${markers}/node-env.log'`,
    `exec '${process.execPath}' "$@"`,
  ]);
  if (options.cosignExitCode !== undefined) {
    await writeExecutable("cosign", [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> '${markers}/cosign.log'`,
      `exit ${options.cosignExitCode}`,
    ]);
  }

  const probesPath = join(root, "probes.json");
  await writeFile(probesPath, `${JSON.stringify(readyProbeResults())}\n`, "utf8");
  return {
    bin,
    markers,
    probesPath,
    token: `htgw_${"t".repeat(43)}`,
    port: await freePort(),
  };
}

async function makeReleaseBundle(root) {
  const source = join(root, "release-source");
  await mkdir(join(source, "dist"), { recursive: true });
  await writeFile(join(source, "package.json"), '{"name":"@humanthread/local-gateway","version":"0.1.6"}\n', "utf8");
  await writeFile(join(source, "dist", "index.js"), "console.log('gateway');\n", "utf8");
  const bundle = join(root, "humanthread-gateway-0.1.6.tar.gz");
  await new Promise((resolve, reject) => {
    const child = spawn("tar", ["-czf", bundle, "-C", source, "."], { stdio: "ignore" });
    child.once("error", reject);
    child.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`tar exited ${code}`))));
  });
  const bytes = await readFile(bundle);
  return { bundle, digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}` };
}

function baseArguments(root, bundle, digest, probesPath, port) {
  return [
    "--platform-url", "https://platform.internal",
    "--company-ref", "company-fixture",
    "--ha-group-ref", "ha-group-fixture",
    "--binding-token-stdin",
    "--installation-id", "installation-fixture",
    "--role", "leader",
    "--release-bundle", bundle,
    "--release-digest", digest,
    "--probes", probesPath,
    "--prefix", join(root, "host"),
    "--port", String(port ?? 43_180),
  ];
}

async function runInstaller(cwd, bin, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", [installerPath, ...args], {
      cwd,
      env: { ...process.env, PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: cwd },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (chunk) => stdout.push(String(chunk)));
    child.stderr.on("data", (chunk) => stderr.push(String(chunk)));
    child.once("error", reject);
    child.once("exit", (code) => {
      resolve({ code, stdout: stdout.join(""), stderr: stderr.join("") });
    });
    child.stdin.end(options.stdin ?? "");
  });
}

async function freePort() {
  const server = createServer();
  const port = await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function modeOf(path) {
  return (await stat(path)).mode & 0o777;
}

async function pathExists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
