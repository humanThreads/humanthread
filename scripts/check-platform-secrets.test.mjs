import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  scanPlatformSecretPaths,
  scanPlatformSecrets,
} from "./check-platform-secrets.mjs";

async function fixture(files) {
  const root = await mkdtemp(join(tmpdir(), "humanthread-secret-scan-"));
  for (const [path, content] of Object.entries(files)) {
    const target = join(root, path);
    await mkdir(join(target, ".."), { recursive: true });
    await writeFile(target, content);
  }
  return root;
}

test("flags a recoverable model credential in a platform contract fixture", async () => {
  const root = await fixture({
    "packages/shared/src/local-gateway.ts": [
      "export const view = {",
      '  apiKey: "fixture-model-key",',
      "};",
    ].join("\n"),
  });

  const result = await scanPlatformSecrets({ root });

  assert.equal(result.ok, false);
  assert.deepEqual(result.findings, [{
    path: "packages/shared/src/local-gateway.ts",
    line: 2,
    field: "apiKey",
    rule: "recoverable-secret-field",
  }]);
  assert.equal(JSON.stringify(result).includes("fixture-model-key"), false);
});

test("allows security tests to name forbidden fields without embedding a value", async () => {
  const root = await fixture({
    "packages/shared/src/local-gateway.test.ts": [
      "const forbiddenFields = [",
      '  "apiKey",',
      '  "bootstrapToken",',
      "];",
    ].join("\n"),
    "apps/web/src/lib/local-gateway/device-auth.ts": [
      "const result = { ok: false, code: \"invalid_signature\" };",
    ].join("\n"),
  });

  const result = await scanPlatformSecrets({ root });

  assert.deepEqual(result, { ok: true, findings: [] });
});

test("allows negative contract fixtures to place forbidden fields inside each value", async () => {
  const root = await fixture({
    "apps/web/src/lib/local-gateway/request.test.ts": [
      "for (const forbidden of [",
      '  { encryptedValue: "must-not-pass" },',
      '  { apiKey: "must-not-pass" },',
      "]) {}",
    ].join("\n"),
  });

  const result = await scanPlatformSecrets({ root });

  assert.deepEqual(result, { ok: true, findings: [] });
});

test("rejects credential values with token or private-key shapes without echoing them", async () => {
  const root = await fixture({
    "apps/web/src/lib/local-gateway/fixture.ts": [
      'const model = "sk-live-0123456789abcdef";',
      'const key = "-----BEGIN PRIVATE KEY-----";',
      'const dsn = "mysql://user:password@database.internal/app";',
    ].join("\n"),
  });

  const result = await scanPlatformSecrets({ root });

  assert.equal(result.ok, false);
  assert.deepEqual(result.findings.map((finding) => finding.rule), [
    "model-key-value",
    "private-key-value",
    "database-dsn-value",
  ]);
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes("0123456789abcdef"), false);
  assert.equal(serialized.includes("database.internal"), false);
});

test("scans only the declared platform contract and ingress surface", async () => {
  const root = await fixture({
    "packages/shared/src/local-gateway.ts": 'export const forbidden = { apiKey: "fixture" };',
    "apps/web/src/app/api/gateway/events/route.ts": "export const runtime = 'nodejs';",
    "apps/web/src/lib/local-gateway/device-auth.ts": "export const ok = true;",
    "unrelated/notes.md": 'apiKey: "fixture"',
  });

  assert.deepEqual(scanPlatformSecretPaths({ root }), [
    "apps/web/src/app/api/gateway",
    "apps/web/src/lib/local-gateway",
    "packages/shared/src/gateway-assignment.ts",
    "packages/shared/src/gateway-assignment.test.ts",
    "packages/shared/src/local-gateway.ts",
    "packages/shared/src/local-gateway.test.ts",
  ]);
});

test("does not exempt a real credential value merely because it appears in a test file", async () => {
  const root = await fixture({
    "packages/shared/src/local-gateway.test.ts": 'const model = "sk-live-0123456789abcdef";',
  });

  const result = await scanPlatformSecrets({ root });

  assert.deepEqual(result.findings, [{
    path: "packages/shared/src/local-gateway.test.ts",
    line: 1,
    field: "value",
    rule: "model-key-value",
  }]);
});
