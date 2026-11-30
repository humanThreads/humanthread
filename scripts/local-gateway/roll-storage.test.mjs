import assert from "node:assert/strict";
import { test } from "node:test";

import { rollGatewayStorage } from "./roll-storage.mjs";

test("annotates maintenance before restarting the exact PVC deployment", async () => {
  const calls = [];
  const result = await rollGatewayStorage({
    maintenanceTimeoutMs: 1,
    run: async (command, args) => {
      calls.push([command, ...args]);
      if (args.includes("jsonpath={.status.readyReplicas}")) return "0";
      return "";
    },
  });

  assert.deepEqual(result, {
    namespace: "humanthread-gateway",
    deployment: "humanthread-local-gateway",
    status: "rolled",
  });
  assert.deepEqual(calls.map((call) => call.slice(0, 5)), [
    ["kubectl", "-n", "humanthread-gateway", "annotate", "deployment"],
    ["kubectl", "-n", "humanthread-gateway", "get", "deployment"],
    ["kubectl", "-n", "humanthread-gateway", "rollout", "restart"],
    ["kubectl", "-n", "humanthread-gateway", "rollout", "status"],
    ["kubectl", "-n", "humanthread-gateway", "annotate", "deployment"],
  ]);
});

test("does not restart until readiness is blocked", async () => {
  for (const ready of ["", "1", "2"]) {
    await assert.rejects(rollGatewayStorage({
      maintenanceTimeoutMs: 1,
      run: async (_command, args) => args.includes("jsonpath={.status.readyReplicas}") ? ready : "",
    }), /did not enter storage maintenance/u);
  }
});

test("removes a short-lived blocking annotation when readiness never changes", async () => {
  const calls = [];
  await assert.rejects(rollGatewayStorage({
    maintenanceTimeoutMs: 1,
    run: async (_command, args) => {
      calls.push(args);
      return args.includes("jsonpath={.status.readyReplicas}") ? "1" : "";
    },
  }), /did not enter storage maintenance/u);
  assert.equal(calls.at(-1)?.[2], "annotate");
  assert.equal(calls.at(-1)?.at(-1), "humanthread.io/storage-maintenance-");
});

test("rejects command injection through namespace or deployment names", async () => {
  for (const input of [
    { namespace: "gateway;restart" },
    { namespace: "../gateway" },
    { deployment: "gateway --all" },
    { deployment: "" },
    { maintenanceTimeoutMs: 0 },
    { maintenanceTimeoutMs: Number.NaN },
  ]) {
    await assert.rejects(rollGatewayStorage({ ...input, run: async () => "" }), /invalid/u);
  }
});

test("removes the blocking annotation when rollout fails", async () => {
  const calls = [];
  await assert.rejects(rollGatewayStorage({
    maintenanceTimeoutMs: 1,
    run: async (_command, args) => {
      calls.push(args);
      if (args.includes("jsonpath={.status.readyReplicas}")) return "0";
      if (args[2] === "rollout" && args[3] === "status") throw new Error("rollout failed");
      return "";
    },
  }), /rollout failed/u);
  assert.equal(calls.at(-1)?.[2], "annotate");
  assert.equal(calls.at(-1)?.at(-1), "humanthread.io/storage-maintenance-");
});
