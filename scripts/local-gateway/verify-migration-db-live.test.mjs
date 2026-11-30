import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const script = join(dirname(fileURLToPath(import.meta.url)), "verify-migration-db-live.mjs");

function run(argumentsList, environment = {}) {
  return spawnSync(process.execPath, [script, ...argumentsList], {
    encoding: "utf8",
    env: { ...process.env, DATABASE_URL: "", ...environment },
    timeout: 120_000,
  });
}

describe("verify-migration-db-live", () => {
  it("defaults to the explicit pending marker without touching a database", () => {
    const result = run([]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /待验证/u);
  });

  it("rejects unknown arguments", () => {
    const result = run(["--databse"]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /未知参数/u);
  });
});
