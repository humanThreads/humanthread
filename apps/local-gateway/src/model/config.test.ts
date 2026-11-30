import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { readModelRelayConfig } from "./config";

const paths: string[] = [];

afterEach(async () => {
  await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function configFile(value: unknown): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "humanthread-model-config-"));
  paths.push(root);
  const path = join(root, "routes.json");
  await writeFile(path, JSON.stringify(value), "utf8");
  return path;
}

describe("model relay configuration", () => {
  it("loads strict versioned routes from the private runtime file", async () => {
    const path = await configFile({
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
    });

    await expect(readModelRelayConfig(path)).resolves.toEqual({
      routes: [expect.objectContaining({
        channelId: "channel-primary",
        provider: "openai",
        routeVersion: 1,
      })],
    });
  });

  it("fails closed for unknown fields, missing routes and malformed upstream credentials", async () => {
    const validRoute = {
      channelId: "channel-primary",
      provider: "openai",
      protocol: "openai_responses",
      model: "gpt-5.2",
      priority: 10,
      sameModelCompatible: false,
      routeVersion: 1,
      upstreamBaseUrl: "https://provider.internal/v1/",
      unitPriceMicroUsdPerMinute: 1,
    };
    await expect(readModelRelayConfig(await configFile({
      version: 1,
      routes: [validRoute],
    }))).rejects.toThrow(/invalid/u);
    await expect(readModelRelayConfig(await configFile({
      version: 1,
      routes: [{ ...validRoute, upstreamBaseUrl: "https://user:password@provider.internal/v1/" }],
    }))).rejects.toThrow(/invalid/u);
    await expect(readModelRelayConfig(await configFile({
      version: 1,
      routes: [{ ...validRoute, upstreamBaseUrl: "ftp://provider.internal/v1/" }],
    }))).rejects.toThrow(/invalid/u);
    await expect(readModelRelayConfig(await configFile({ version: 1, routes: [] })))
      .rejects.toThrow(/invalid/u);
  });
});
