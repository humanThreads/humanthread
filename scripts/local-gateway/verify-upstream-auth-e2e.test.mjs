import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const script = join(dirname(fileURLToPath(import.meta.url)), "verify-upstream-auth-e2e.mjs");

function run(argumentsList) {
  return spawnSync(process.execPath, [script, ...argumentsList], {
    encoding: "utf8",
    env: { ...process.env },
    timeout: 180_000,
  });
}

describe("verify-upstream-auth-e2e", () => {
  it("requires --live and exits 2 with usage for bare invocation", () => {
    const result = run([]);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stdout + result.stderr, /--live/u);
    assert.match(result.stdout + result.stderr, /用法/u);
  });

  it("passes every upstream auth check against a strict local HTTP upstream", () => {
    const result = run(["--live"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /upstream_auth_e2e_ok checks=\d+ upstream=strict-local-http/u);
    const lines = result.stdout.split("\n").filter((line) => line.startsWith("check="));
    assert.ok(lines.length >= 6, result.stdout);
    assert.ok(lines.every((line) => line.includes("status=passed")), result.stdout);
  });

  it("maps a real upstream 401 to a stable relay error without leaking the upstream key", () => {
    const result = run(["--live"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /check=upstream_401_stable_error status=passed/u);
    assert.match(result.stdout, /gateway_upstream_unavailable/u);
    assert.doesNotMatch(result.stdout, /upstream-key-[A-Za-z0-9_-]{8,}/u);
  });
});
