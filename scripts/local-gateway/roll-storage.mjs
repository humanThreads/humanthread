import { parseArgs } from "node:util";

export async function rollGatewayStorage({
  namespace = "humanthread-gateway",
  deployment = "humanthread-local-gateway",
  maintenanceTimeoutMs = 60_000,
  run = runCommand,
} = {}) {
  if (!safeDnsLabel(namespace)) throw new Error("namespace is invalid");
  if (!safeDnsLabel(deployment)) throw new Error("deployment is invalid");
  if (!Number.isSafeInteger(maintenanceTimeoutMs) || maintenanceTimeoutMs < 1) {
    throw new Error("maintenanceTimeoutMs is invalid");
  }

  await run("kubectl", ["-n", namespace, "annotate", "deployment", deployment,
    "humanthread.io/storage-maintenance=blocked", "--overwrite"]);
  try {
    await waitForBlockedReadiness(run, namespace, deployment, maintenanceTimeoutMs);
  } catch (error) {
    await removeMaintenance(run, namespace, deployment);
    throw error;
  }
  await run("kubectl", ["-n", namespace, "rollout", "restart", "deployment", deployment]);
  try {
    await run("kubectl", ["-n", namespace, "rollout", "status", "deployment", deployment, "--timeout=10m"]);
  } catch (error) {
    await removeMaintenance(run, namespace, deployment);
    throw error;
  }
  await removeMaintenance(run, namespace, deployment);
  return { namespace, deployment, status: "rolled" };
}

async function removeMaintenance(run, namespace, deployment) {
  try {
    await run("kubectl", ["-n", namespace, "annotate", "deployment", deployment,
      "humanthread.io/storage-maintenance-"]);
  } catch {
    // Preserve the maintenance or rollout failure. Operators can remove the annotation manually.
  }
}

async function waitForBlockedReadiness(run, namespace, deployment, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const result = await run("kubectl", ["-n", namespace, "get", "deployment", deployment,
      "-o", "jsonpath={.status.readyReplicas}"]);
    if (String(result ?? "").trim() === "0") return;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error("gateway readiness did not enter storage maintenance");
}

function safeDnsLabel(value) {
  return typeof value === "string"
    && value.length <= 63
    && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(value);
}

async function runCommand(command, args) {
  const { spawn } = await import("node:child_process");
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (chunk) => stdout.push(String(chunk)));
    child.stderr.on("data", (chunk) => stderr.push(String(chunk)));
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolve(stdout.join(""));
      else reject(new Error(`${command} exited ${code}: ${stderr.join("").slice(0, 500)}`));
    });
  });
}

async function main() {
  const { values } = parseArgs({
    options: {
      namespace: { type: "string", default: "humanthread-gateway" },
      deployment: { type: "string", default: "humanthread-local-gateway" },
    },
    strict: true,
  });
  const result = await rollGatewayStorage(values);
  process.stdout.write(`local_gateway_storage_roll_ok namespace=${result.namespace} deployment=${result.deployment}\n`);
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  await main();
}
