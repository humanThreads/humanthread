import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const schema = readFileSync(new URL("./model-gateway-schema.sql", import.meta.url), "utf8");

describe("模型网关 PostgreSQL schema", () => {
  it("包含账号池、分组、Key、计费、用量和健康表", () => {
    for (const table of ["model_account_pool", "model_upstream_account", "model_group", "model_group_account", "model_api_key", "model_billing_hold", "model_usage_event", "model_account_health_event"]) {
      expect(schema).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
    }
  });

  it("新标识符使用 CHAR(32)，不使用 UUID/序列主键", () => {
    expect(schema).toContain("id CHAR(32) PRIMARY KEY");
    expect(schema).not.toMatch(/\bUUID\b/iu);
    expect(schema).not.toMatch(/\bSERIAL\b/iu);
  });

  it("计费和用量有幂等唯一键与聚合索引", () => {
    expect(schema).toContain("UNIQUE (idempotency_key)");
    expect(schema).toContain("UNIQUE (request_id)");
    expect(schema).toContain("model_usage_event_group_occurred_idx");
    expect(schema).toContain("model_usage_event_account_occurred_idx");
  });
});
