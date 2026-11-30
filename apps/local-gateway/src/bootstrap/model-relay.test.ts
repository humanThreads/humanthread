import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openGatewayDatabase } from "../persistence/sqlite";
import { estimateRequestCostMicroUsd, initializeModelRelay } from "./model-relay";
import { createCredentialEncryptionKey } from "../vault/crypto";
import { createSqliteVaultStore } from "../vault/store";
import { createSqliteModelSiteStore } from "../model/site-store";

const paths: string[] = [];

afterEach(async () => {
  await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("model relay bootstrap", () => {
  it("reserves output cost even when the caller omits max tokens", () => {
    expect(estimateRequestCostMicroUsd({ input: "a".repeat(4_000) })).toBeGreaterThan(1_000);
  });

  it("stays explicitly unconfigured when no private route file exists", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-model-bootstrap-"));
    paths.push(root);
    const database = await openGatewayDatabase({ path: join(root, "gateway.db"), mode: "single" });

    await expect(initializeModelRelay({ database, configFile: null })).resolves.toEqual({
      modelRelay: null,
      routes: [],
    });
    database.close();
  });

  it("stays explicitly unconfigured when the first install has not provisioned a route file", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-model-bootstrap-invalid-"));
    paths.push(root);
    const database = await openGatewayDatabase({ path: join(root, "gateway.db"), mode: "single" });

    await expect(initializeModelRelay({
      database,
      configFile: join(root, "missing-routes.json"),
    })).resolves.toEqual({ modelRelay: null, routes: [] });
    database.close();
  });

  it("rejects a configured route path that exists but cannot be read", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-model-bootstrap-unreadable-"));
    paths.push(root);
    const database = await openGatewayDatabase({ path: join(root, "gateway.db"), mode: "single" });

    await expect(initializeModelRelay({
      database,
      configFile: root,
    })).rejects.toThrow(/could not be read/u);
    database.close();
  });

  it("builds a relay only from a strict route configuration file", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-model-bootstrap-valid-"));
    paths.push(root);
    const database = await openGatewayDatabase({ path: join(root, "gateway.db"), mode: "single" });
    const configFile = join(root, "routes.json");
    await writeFile(configFile, JSON.stringify({
      version: 1,
      routes: [{
        channelId: "channel-primary",
        provider: "openai",
        protocol: "openai_responses",
        model: "gpt-5.2",
        priority: 10,
        sameModelCompatible: false,
        routeVersion: 1,
        upstreamBaseUrl: "https://provider.internal/v1/",
        unitPriceMicroUsdPerMillionTokens: { input: 1, output: 2 },
      }],
    }), "utf8");

    await expect(initializeModelRelay({ database, configFile })).resolves.toMatchObject({
      modelRelay: { handle: expect.any(Function) },
      routes: [expect.objectContaining({ model: "gpt-5.2" })],
    });
    database.close();
  });

  it("builds relay routes from the local model site store instead of a static route file", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-model-bootstrap-sites-"));
    paths.push(root);
    const database = await openGatewayDatabase({ path: join(root, "gateway.db"), mode: "single" });
    const masterKey = createCredentialEncryptionKey("fixture-model-site-key-material-32");
    const vault = createSqliteVaultStore(database);
    const store = createSqliteModelSiteStore({
      database,
      vault,
      masterKey,
      scope: { companyId: "company-a", haGroupId: "a".repeat(32), nodeId: "b".repeat(32) },
      resolveProjectHaGroup: async (projectId) => projectId === "project-a" ? "a".repeat(32) : null,
    });
    const site = await store.create({
      projectId: "project-a",
      name: "Primary OpenAI",
      provider: "openai",
      protocol: "openai_responses",
      endpoint: "https://provider.internal/v1/",
      credentialName: "MODEL_API_KEY",
      apiKey: "fixture-upstream-key",
      models: [{ model: "gpt-5.2", displayName: "GPT 5.2" }],
      timeoutMs: 60_000,
      maxRetries: 2,
      maxConcurrency: 8,
      priority: 10,
      actorUserId: "user-a",
    });

    const initialized = await initializeModelRelay({
      database,
      configFile: null,
      vault,
      masterKey,
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      projectIds: ["project-a"],
      sites: store,
    });

    expect(initialized.routes).toEqual([expect.objectContaining({
      siteId: site.siteId,
      routeId: site.routes[0]!.routeId,
      model: "gpt-5.2",
      upstreamBaseUrl: "https://provider.internal/v1/",
    })]);
    expect(initialized.modelRelay).not.toBeNull();
    database.close();
  });
});
