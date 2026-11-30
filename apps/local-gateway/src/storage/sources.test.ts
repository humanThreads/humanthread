import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openGatewayDatabase } from "../persistence/sqlite";
import { createStorageSourceStore } from "./sources";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function bench() {
  const root = await mkdtemp(join(tmpdir(), "gateway-storage-sources-"));
  roots.push(root);
  const database = await openGatewayDatabase({ path: join(root, "gateway.db"), mode: "single" });
  const store = createStorageSourceStore({
    database,
    scope: { companyId: "company_test", haGroupId: "a".repeat(32) },
  });
  return { database, store };
}

describe("storage source store", () => {
  it("creates, lists and removes a source", async () => {
    const { database, store } = await bench();
    const created = store.create({ name: "worker-data", kind: "pvc", endpoint: "humanthread-worker-data", options: { namespace: "humanthread-gateway", claim: "humanthread-worker-data" } });
    expect(store.list()).toMatchObject([{ name: "worker-data", kind: "pvc", endpoint: "humanthread-worker-data" }]);
    store.remove(created.sourceId);
    expect(store.list()).toEqual([]);
    database.close();
  });

  it("allows multiple sources of the same kind with distinct names", async () => {
    const { database, store } = await bench();
    store.create({ name: "pvc-a", kind: "pvc", endpoint: "claim-a", options: { namespace: "ns", claim: "claim-a" } });
    store.create({ name: "pvc-b", kind: "pvc", endpoint: "claim-b", options: { namespace: "ns", claim: "claim-b" } });
    expect(store.list().map((source) => source.name)).toEqual(["pvc-a", "pvc-b"]);
    database.close();
  });

  it("rejects duplicate names and invalid kinds", async () => {
    const { database, store } = await bench();
    store.create({ name: "worker-data", kind: "pvc", endpoint: "claim", options: { namespace: "humanthread-gateway", claim: "claim" } });
    expect(() => store.create({ name: "worker-data", kind: "pvc", endpoint: "other", options: { namespace: "humanthread-gateway", claim: "other" } })).toThrow(/已存在/u);
    expect(() => store.create({ name: "bad", kind: "s3", endpoint: "x" })).toThrow(/类型/u);
    database.close();
  });
});
