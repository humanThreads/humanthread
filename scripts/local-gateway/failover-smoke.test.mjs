import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const script = join(dirname(fileURLToPath(import.meta.url)), "failover-smoke.mjs");

function run(argumentsList, environment = {}) {
  return spawnSync(process.execPath, [script, ...argumentsList], {
    encoding: "utf8",
    env: { ...process.env, ...environment },
    timeout: 120_000,
  });
}

describe("failover-smoke", () => {
  it("runs the in-process dry-run without external dependencies", () => {
    const result = run(["--dry-run"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /HA dry-run smoke passed: 8 checks/u);
  });

  it("requires a real Redis URL for --live instead of silently passing", () => {
    const result = run(["--live"], { HUMANTHREAD_GATEWAY_HA_REDIS_URL: "" });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /HUMANTHREAD_GATEWAY_HA_REDIS_URL/u);
  });

  it("rejects unknown arguments", () => {
    const result = run(["--live-all"]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /未知参数/u);
  });
});
