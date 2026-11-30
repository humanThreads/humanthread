import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

import { ONBOARDING_STEP_KEYS, evaluateInstallGate } from "./onboard-gate.mjs";

const gatePath = new URL("./onboard-gate.mjs", import.meta.url).pathname;

function readyProbeResults() {
  return {
    schemaVersion: 1,
    steps: {
      bind: {
        status: "passed",
        evidence: { registrationId: "registration-fixture", companyRef: "company-fixture" },
      },
      environment: {
        status: "passed",
        evidence: { cpuCores: 8, memoryMiB: 16384, freeDiskBytes: 50_000_000_000, port: 43180 },
        checks: {
          cpu: { ok: true, cores: 8 },
          memory: { ok: true, memoryMiB: 16384 },
          disk: { ok: true, freeBytes: 50_000_000_000 },
          port: { ok: true, port: 43180 },
          clock: { ok: true, source: "chrony" },
        },
      },
      "state-storage": {
        status: "passed",
        evidence: { backend: "local", path: "/var/lib/humanthread-gateway" },
      },
      "worker-mounts": {
        status: "passed",
        evidence: { dataRoot: "/data", mounts: ["nfs"] },
      },
      "capacity-slots": {
        status: "passed",
        evidence: { residentSlots: 2, elasticLimit: 4 },
      },
      "model-credentials": {
        status: "passed",
        evidence: { sites: ["model-site-fixture"], credentialSlots: ["slot:model"] },
      },
      probes: {
        status: "passed",
        evidence: { checkedAt: "2026-11-04T00:00:00.000Z" },
        results: {
          platform: { ok: true, latencyMs: 20 },
          worker: { ok: true, latencyMs: 30 },
          model: { ok: true, latencyMs: 40 },
          storage: { ok: true, latencyMs: 10 },
        },
      },
      ready: { status: "passed", evidence: { decidedBy: "operator" } },
    },
  };
}

async function writeInput(root, value) {
  const path = join(root, "probes.json");
  await writeFile(path, typeof value === "string" ? value : `${JSON.stringify(value)}\n`, "utf8");
  return path;
}

async function runGate(root, input, extraArguments = []) {
  const inputPath = await writeInput(root, input);
  const result = spawnSync(process.execPath, [gatePath, "--input", inputPath, ...extraArguments], {
    cwd: root,
    encoding: "utf8",
  });
  let verdict = null;
  try {
    verdict = JSON.parse(result.stdout);
  } catch {
    verdict = null;
  }
  return { ...result, verdict };
}

async function withTempRoot(run) {
  const root = await mkdtemp(join(tmpdir(), "humanthread-onboard-gate-"));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("exposes the eight ordered onboarding steps", () => {
  assert.deepEqual(ONBOARDING_STEP_KEYS, [
    "bind",
    "environment",
    "state-storage",
    "worker-mounts",
    "capacity-slots",
    "model-credentials",
    "probes",
    "ready",
  ]);
});

test("is ready only when all eight steps passed with evidence", async () => {
  await withTempRoot(async (root) => {
    const result = await runGate(root, readyProbeResults());
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.verdict.code, "gateway_ready");
    assert.equal(result.verdict.status, "ready");
    assert.equal(result.verdict.completed, 8);
    assert.equal(result.verdict.total, 8);
    assert.equal(result.verdict.failedStep, null);
    assert.deepEqual(result.verdict.blockers, []);
    assert.deepEqual(
      result.verdict.steps.map((step) => [step.key, step.status]),
      ONBOARDING_STEP_KEYS.map((key) => [key, "passed"]),
    );
  });
});

test("fails closed on the first missing step and never reaches ready", async () => {
  await withTempRoot(async (root) => {
    const input = readyProbeResults();
    delete input.steps["state-storage"];
    const result = await runGate(root, input);
    assert.equal(result.status, 1);
    assert.equal(result.verdict.code, "gateway_not_ready");
    assert.equal(result.verdict.status, "not_ready");
    assert.equal(result.verdict.failedStep, "state-storage");
    assert.match(result.verdict.blockers.join(","), /state-storage_step_missing/u);
    assert.match(result.stderr, /gateway_not_ready/u);
    assert.equal(result.verdict.ready, undefined);
    const readyStep = result.verdict.steps.find((step) => step.key === "ready");
    assert.equal(readyStep.status, "skipped");
  });
});

test("a step without evidence is not accepted as passed", async () => {
  await withTempRoot(async (root) => {
    const input = readyProbeResults();
    input.steps.bind.evidence = {};
    const result = await runGate(root, input);
    assert.equal(result.status, 1);
    assert.equal(result.verdict.failedStep, "bind");
    assert.deepEqual(result.verdict.blockers, ["bind_evidence_missing"]);
  });
});

test("requires every environment check including clock synchronization", async () => {
  await withTempRoot(async (root) => {
    const input = readyProbeResults();
    input.steps.environment.checks.clock = { ok: false, code: "clock_not_synchronized" };
    const result = await runGate(root, input);
    assert.equal(result.status, 1);
    assert.equal(result.verdict.failedStep, "environment");
    assert.deepEqual(result.verdict.blockers, ["clock_not_synchronized"]);

    const incomplete = readyProbeResults();
    delete incomplete.steps.environment.checks.port;
    const missing = await runGate(root, incomplete);
    assert.equal(missing.status, 1);
    assert.deepEqual(missing.verdict.blockers, ["environment_port_check_missing"]);
  });
});

test("does not treat a running container or an open page as readiness", async () => {
  await withTempRoot(async (root) => {
    const input = readyProbeResults();
    input.steps.probes = {
      status: "passed",
      evidence: { noticedAt: "2026-11-04T00:00:00.000Z" },
      containerRunning: true,
      pageReachable: true,
    };
    const result = await runGate(root, input);
    assert.equal(result.status, 1);
    assert.equal(result.verdict.code, "gateway_not_ready");
    assert.equal(result.verdict.failedStep, "probes");
    assert.ok(result.verdict.blockers.includes("container_running_is_not_readiness"));
    assert.ok(result.verdict.blockers.includes("platform_probe_missing"));
    assert.ok(result.verdict.blockers.includes("worker_probe_missing"));
    assert.ok(result.verdict.blockers.includes("model_probe_missing"));
    assert.ok(result.verdict.blockers.includes("storage_probe_missing"));
  });
});

test("surfaces stable probe failure codes for platform, worker, model and storage", async () => {
  await withTempRoot(async (root) => {
    const input = readyProbeResults();
    input.steps.probes.results.storage = { ok: false, code: "storage_unavailable" };
    const result = await runGate(root, input);
    assert.equal(result.status, 1);
    assert.equal(result.verdict.failedStep, "probes");
    assert.deepEqual(result.verdict.blockers, ["storage_unavailable"]);

    const workerMissing = readyProbeResults();
    delete workerMissing.steps.probes.results.worker;
    const missing = await runGate(root, workerMissing);
    assert.deepEqual(missing.verdict.blockers, ["worker_probe_missing"]);
  });
});

test("ignores a premature ready claim and reports the first blocking step", async () => {
  await withTempRoot(async (root) => {
    const input = readyProbeResults();
    delete input.steps.bind;
    input.steps.ready = { status: "passed", evidence: { claimedBy: "page-opened" } };
    const result = await runGate(root, input);
    assert.equal(result.status, 1);
    assert.equal(result.verdict.failedStep, "bind");
    assert.equal(result.verdict.steps.at(-1).status, "skipped");
  });
});

test("writes the verdict to the requested output file", async () => {
  await withTempRoot(async (root) => {
    const outputPath = join(root, "gate-verdict.json");
    const result = await runGate(root, readyProbeResults(), ["--output", outputPath]);
    assert.equal(result.status, 0, result.stderr);
    const persisted = JSON.parse(await readFile(outputPath, "utf8"));
    assert.equal(persisted.code, "gateway_ready");
    assert.equal(persisted.completed, 8);
  });
});

test("rejects malformed input with exit code 2", async () => {
  await withTempRoot(async (root) => {
    const result = await runGate(root, "{not json");
    assert.equal(result.status, 2);
    assert.equal(result.verdict.code, "invalid_gate_input");
    assert.match(result.stderr, /invalid_gate_input/u);
  });
});

test("direct evaluation returns the same fail-closed verdict", () => {
  const verdict = evaluateInstallGate({
    steps: {
      bind: { status: "passed", evidence: { registrationId: "r" } },
    },
  });
  assert.equal(verdict.code, "gateway_not_ready");
  assert.equal(verdict.failedStep, "environment");
});
