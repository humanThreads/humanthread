import assert from "node:assert/strict";
import test from "node:test";

import {
  providerHarnessSmokeReport,
  redactSmokeReport,
} from "./worker-provider-harness-smoke.mjs";

test("reports blocked without credentials and exposes stable reason codes", () => {
  const report = providerHarnessSmokeReport({
    environment: {},
    requested: ["deepseek", "claude"],
  });

  assert.deepEqual(report, {
    status: "blocked",
    providers: [
      { provider: "deepseek", status: "blocked", reason: "credentials_missing" },
      { provider: "claude", status: "blocked", reason: "credentials_missing" },
    ],
  });
});

test("redacts credential-like values from diagnostic reports", () => {
  assert.deepEqual(redactSmokeReport({
    status: "failed",
    message: "provider rejected sk-test-secret and https://user:password@example.com",
    apiKey: "plain-secret",
  }), {
    status: "failed",
    message: "provider rejected [REDACTED] and [REDACTED]",
  });
});
