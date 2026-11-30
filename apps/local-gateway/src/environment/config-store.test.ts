import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { readEnvironmentConfig, writeEnvironmentConfig, parseWorkerEnv } from "./config-store";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("environment config store", () => {
  it("writes and reads the whitelisted environment files", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-env-"));
    roots.push(root);
    const config = {
      "maven-settings.xml": "<settings/>",
      npmrc: "registry=https://registry.npmjs.org/",
      "pip.conf": "[global]\nindex-url=https://pypi.org/simple",
      "worker.env": "MAVEN_OPTS=-Xmx1g\n",
    };
    await expect(writeEnvironmentConfig(root, config)).resolves.toEqual(config);
    await expect(readEnvironmentConfig(root)).resolves.toEqual(config);
  });

  it("rejects unknown files, oversized content and malformed env lines", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-env-"));
    roots.push(root);
    await expect(writeEnvironmentConfig(root, { "settings.xml": "x" })).rejects.toThrow("environment_config_unknown_file");
    await expect(writeEnvironmentConfig(root, { npmrc: "x".repeat(300_000) })).rejects.toThrow("environment_config_too_large");
    await expect(writeEnvironmentConfig(root, { "worker.env": "BAD LINE" })).rejects.toThrow("environment_config_invalid_env");
  });

  it("parses worker env while ignoring comments and blanks", () => {
    expect(parseWorkerEnv("# comment\n\nMAVEN_OPTS=-Xmx1g\nPIP_INDEX_URL=https://pypi.org/simple\n")).toEqual({
      MAVEN_OPTS: "-Xmx1g",
      PIP_INDEX_URL: "https://pypi.org/simple",
    });
  });
});
