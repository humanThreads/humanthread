#!/usr/bin/env node
/**
 * HumanThread 本地网关：8 步引导与就绪门禁（plain JS，无需构建）。
 *
 * 用法：
 *   node onboard-gate.mjs --input <probe-results.json> [--output <verdict.json>]
 *
 * 输入（由安装引导/探针采集器生成，不得包含任何凭据明文）：
 * {
 *   "schemaVersion": 1,
 *   "steps": {
 *     "bind":               { "status": "passed", "evidence": { ... } },
 *     "environment":        { "status": "passed", "evidence": { ... },
 *                             "checks": { "cpu": {"ok":true}, "memory": {...},
 *                                         "disk": {...}, "port": {...}, "clock": {...} } },
 *     "state-storage":      { "status": "passed", "evidence": { ... } },
 *     "worker-mounts":      { "status": "passed", "evidence": { ... } },
 *     "capacity-slots":     { "status": "passed", "evidence": { ... } },
 *     "model-credentials":  { "status": "passed", "evidence": { ... } },
 *     "probes":             { "status": "passed", "evidence": { ... },
 *                             "results": { "platform": {"ok":true}, "worker": {"ok":true},
 *                                          "model": {"ok":true}, "storage": {"ok":true} } }
 *   }
 * }
 *
 * 退出码：0 = gateway_ready；1 = gateway_not_ready；2 = 输入/用法非法。
 * 重要：「容器 Running / 页面可打开」不构成就绪证据；探针未全部通过不允许接任务。
 */

import { readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

export const ONBOARDING_STEPS = [
  { key: "bind", title: "绑定网关注册与公司/HA 组" },
  { key: "environment", title: "检查 CPU、内存、磁盘、端口与时钟" },
  { key: "state-storage", title: "选择状态存储（本地/PVC/共享）" },
  { key: "worker-mounts", title: "配置 Worker 挂载与 /data 后端" },
  { key: "capacity-slots", title: "配置常驻槽位与弹性上限" },
  { key: "model-credentials", title: "配置模型站点与凭证" },
  { key: "probes", title: "执行平台/Worker/模型/存储探针" },
  { key: "ready", title: "就绪并允许接入任务" },
];

export const ONBOARDING_STEP_KEYS = ONBOARDING_STEPS.map((step) => step.key);

const ENVIRONMENT_CHECKS = ["cpu", "memory", "disk", "port", "clock"];
const READINESS_PROBES = ["platform", "worker", "model", "storage"];
const CONTAINER_ONLY_EVIDENCE_KEYS = new Set(["containerRunning", "pageReachable", "container_running", "page_reachable"]);

export class GateInputError extends Error {
  constructor(message) {
    super(message);
    this.code = "invalid_gate_input";
  }
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyObject(value) {
  return isPlainObject(value) && Object.keys(value).length > 0;
}

function stepResult(step, status, extra = {}) {
  return { key: step.key, title: step.title, status, ...extra };
}

function probeShortcutOnly(value) {
  const keys = Object.keys(value).filter((key) => !["status", "evidence", "reason", "results", "checkedAt"].includes(key));
  return keys.length > 0 && keys.every((key) => CONTAINER_ONLY_EVIDENCE_KEYS.has(key));
}

function evaluateStep(step, value) {
  if (value === undefined) {
    return { ok: false, blockers: [`${step.key}_step_missing`] };
  }
  if (!isPlainObject(value)) {
    return { ok: false, blockers: [`${step.key}_step_invalid`] };
  }
  if (value.status !== "passed") {
    const code = typeof value.code === "string" && value.code.length > 0 ? value.code : `${step.key}_step_not_passed`;
    return { ok: false, blockers: [code] };
  }
  if (!nonEmptyObject(value.evidence)) {
    return { ok: false, blockers: [`${step.key}_evidence_missing`] };
  }
  if (step.key === "environment") {
    return evaluateEnvironment(value);
  }
  if (step.key === "probes") {
    return evaluateProbes(value);
  }
  return { ok: true, blockers: [] };
}

function evaluateEnvironment(value) {
  if (!isPlainObject(value.checks)) {
    return { ok: false, blockers: ["environment_checks_missing"] };
  }
  const blockers = [];
  for (const name of ENVIRONMENT_CHECKS) {
    const check = value.checks[name];
    if (!isPlainObject(check)) {
      blockers.push(`environment_${name}_check_missing`);
      continue;
    }
    if (check.ok !== true) {
      blockers.push(typeof check.code === "string" && check.code.length > 0 ? check.code : `environment_${name}_check_failed`);
    }
  }
  return { ok: blockers.length === 0, blockers };
}

function evaluateProbes(value) {
  const blockers = [];
  const results = isPlainObject(value.results) ? value.results : null;
  if (results === null) {
    if (probeShortcutOnly(value)) blockers.push("container_running_is_not_readiness");
    for (const name of READINESS_PROBES) blockers.push(`${name}_probe_missing`);
    return { ok: false, blockers };
  }
  for (const name of READINESS_PROBES) {
    const probe = results[name];
    if (!isPlainObject(probe)) {
      blockers.push(`${name}_probe_missing`);
      continue;
    }
    if (probe.ok !== true) {
      blockers.push(typeof probe.code === "string" && probe.code.length > 0 ? probe.code : `${name}_probe_failed`);
    }
  }
  return { ok: blockers.length === 0, blockers };
}

/**
 * 顺序校验 8 步：任一前置步骤失败即停止推进，ready 由门禁自行计算，
 * 不信任输入中的 ready 声明（防止「容器 Running / 页面可打开」被当成就绪）。
 */
export function evaluateInstallGate(input) {
  if (!isPlainObject(input) || !isPlainObject(input.steps)) {
    return invalidVerdict("invalid_gate_input", "input must be an object with a steps object");
  }
  const steps = input.steps;
  const blockers = [];
  const evaluated = [];
  let failedStep = null;

  for (const step of ONBOARDING_STEPS) {
    if (step.key === "ready") {
      evaluated.push(failedStep === null ? stepResult(step, "passed") : stepResult(step, "skipped"));
      continue;
    }
    if (failedStep !== null) {
      evaluated.push(stepResult(step, "skipped"));
      continue;
    }
    const result = evaluateStep(step, steps[step.key]);
    if (result.ok) {
      evaluated.push(stepResult(step, "passed"));
      continue;
    }
    failedStep = step.key;
    blockers.push(...result.blockers);
    evaluated.push(stepResult(step, "failed", { blockers: [...result.blockers] }));
  }

  const ready = failedStep === null;
  const completed = evaluated.filter((step) => step.status === "passed").length;
  return {
    schemaVersion: 1,
    code: ready ? "gateway_ready" : "gateway_not_ready",
    status: ready ? "ready" : "not_ready",
    completed,
    total: ONBOARDING_STEPS.length,
    steps: evaluated,
    failedStep,
    blockers,
    nextAction: ready ? null : nextActionFor(failedStep, blockers),
    readinessRule: "所有 8 步通过且平台/Worker/模型/存储探针全部通过才允许接任务；容器 Running 或页面可打开不算就绪。",
  };
}

function nextActionFor(failedStep, blockers) {
  const step = ONBOARDING_STEPS.find((candidate) => candidate.key === failedStep);
  const title = step ? step.title : failedStep;
  return `先完成「${failedStep}·${title}」并修复 ${blockers.join(", ")}，然后重新执行安装引导门禁。`;
}

function invalidVerdict(code, message) {
  return {
    schemaVersion: 1,
    code,
    status: "not_ready",
    completed: 0,
    total: ONBOARDING_STEPS.length,
    steps: [],
    failedStep: null,
    blockers: [message],
    nextAction: "修正输入 JSON 后重试。",
  };
}

function parseArguments(argv) {
  const options = { input: null, output: null };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--input") {
      options.input = argv[index + 1] ?? null;
      index += 1;
      continue;
    }
    if (argument === "--output") {
      options.output = argv[index + 1] ?? null;
      index += 1;
      continue;
    }
    if (argument === "--help" || argument === "-h") {
      options.help = true;
      continue;
    }
    throw new GateInputError(`unknown argument: ${argument}`);
  }
  return options;
}

async function readInput(input) {
  if (!input) throw new GateInputError("--input is required");
  const text = input === "-" ? await readStdin() : await readFile(input, "utf8");
  try {
    return JSON.parse(text);
  } catch {
    throw new GateInputError(`input is not valid JSON: ${basename(input)}`);
  }
}

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    process.stdin.once("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.once("error", reject);
  });
}

async function persistVerdict(output, verdict) {
  const directory = dirname(output);
  const temporary = join(directory, `.${basename(output)}.${process.pid}.tmp`);
  await writeFile(temporary, `${JSON.stringify(verdict, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, output);
}

export async function main(argv = process.argv.slice(2)) {
  let options;
  let verdict;
  try {
    options = parseArguments(argv);
    if (options.help) {
      process.stdout.write("usage: node onboard-gate.mjs --input <probe-results.json> [--output <verdict.json>]\n");
      return 0;
    }
    const input = await readInput(options.input);
    verdict = evaluateInstallGate(input);
  } catch (error) {
    const code = error instanceof GateInputError ? error.code : "invalid_gate_input";
    verdict = invalidVerdict(code, error instanceof Error ? error.message : String(error));
    process.stdout.write(`${JSON.stringify(verdict, null, 2)}\n`);
    process.stderr.write(`${code}\n`);
    return 2;
  }

  if (options.output) {
    try {
      await persistVerdict(options.output, verdict);
    } catch (error) {
      process.stderr.write(`gate_verdict_write_failed: ${error instanceof Error ? error.message : String(error)}\n`);
      return 2;
    }
  }
  process.stdout.write(`${JSON.stringify(verdict, null, 2)}\n`);
  if (verdict.code === "gateway_ready") return 0;
  process.stderr.write("gateway_not_ready\n");
  return 1;
}

const invokedDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  process.exitCode = await main();
}
