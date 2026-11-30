import { describe, expect, it } from "vitest";

import { loadGatewayConfig } from "./config";

const digest = `sha256:${"a".repeat(64)}`;

function environment(overrides: Record<string, string | undefined> = {}) {
  return {
    HUMANTHREAD_GATEWAY_PLATFORM_URL: "https://platform.internal",
    HUMANTHREAD_GATEWAY_COMPANY_REF: "company-ref-1",
    HUMANTHREAD_GATEWAY_HA_GROUP_REF: "ha-ref-1",
    HUMANTHREAD_GATEWAY_BINDING_TOKEN_REF: "binding-ref-1",
    HUMANTHREAD_GATEWAY_BINDING_TOKEN_FILE: "/var/lib/humanthread-gateway/binding-token",
    HUMANTHREAD_GATEWAY_ROLE: "leader",
    HUMANTHREAD_GATEWAY_IMAGE_DIGEST: digest,
    HUMANTHREAD_GATEWAY_DATA_DIR: "/var/lib/humanthread-gateway",
    HUMANTHREAD_GATEWAY_INSTALLATION_ID: "installation-fixture-1",
    ...overrides,
  };
}

describe("local gateway configuration", () => {
  it("accepts a non-secret platform binding reference and a fixed image digest", () => {
    expect(loadGatewayConfig(environment())).toMatchObject({
      host: "0.0.0.0",
      port: 43180,
      platformUrl: "https://platform.internal",
      imageDigest: digest,
      dataDir: "/var/lib/humanthread-gateway",
      installationId: "installation-fixture-1",
      role: "leader",
      bindingTokenFile: "/var/lib/humanthread-gateway/binding-token",
    });
  });

  it("defaults the central log root to /logs and accepts an absolute override", () => {
    expect(loadGatewayConfig(environment()).logsDir).toBe("/logs");
    expect(loadGatewayConfig(environment({ HUMANTHREAD_GATEWAY_LOGS_DIR: "/srv/humanthread/logs" })).logsDir)
      .toBe("/srv/humanthread/logs");
  });

  it("rejects a relative log root", () => {
    expect(() => loadGatewayConfig(environment({ HUMANTHREAD_GATEWAY_LOGS_DIR: "logs" }))).toThrow(/log root/i);
  });

  it("rejects credential-bearing URLs and unapproved host/port values", () => {
    for (const platformUrl of [
      "https://user:password@platform.internal",
      "https://platform.internal/path?token=value",
      "ftp://platform.internal",
    ]) {
      expect(() => loadGatewayConfig(environment({ HUMANTHREAD_GATEWAY_PLATFORM_URL: platformUrl })))
        .toThrow(/platform URL/u);
    }
    expect(() => loadGatewayConfig(environment({ HUMANTHREAD_GATEWAY_HOST: "public.example.com" })))
      .toThrow(/host/u);
    expect(() => loadGatewayConfig(environment({ HUMANTHREAD_GATEWAY_PORT: "70000" })))
      .toThrow(/port/u);
  });

  it("rejects latest, tags and malformed image digests", () => {
    for (const imageDigest of ["latest", "gateway:1.0.0", "sha256:short", `sha512:${"a".repeat(64)}`]) {
      expect(() => loadGatewayConfig(environment({ HUMANTHREAD_GATEWAY_IMAGE_DIGEST: imageDigest })))
        .toThrow(/image digest/u);
    }
  });

  it("rejects raw token, private key and database fields from process configuration", () => {
    for (const name of [
      "HUMANTHREAD_GATEWAY_BINDING_TOKEN",
      "HUMANTHREAD_GATEWAY_DEVICE_PRIVATE_KEY",
      "DATABASE_URL",
      "REDIS_PASSWORD",
      "HUMANTHREAD_GATEWAY_MODEL_KEY",
      "HUMANTHREAD_GATEWAY_DATABASE_PASSWORD",
      "HUMANTHREAD_GATEWAY_PRIVATE_KEY",
      "HUMANTHREAD_GATEWAY_SECRET_VALUE",
    ]) {
      expect(() => loadGatewayConfig(environment({ [name]: "forbidden-value" })))
        .toThrow(/not allowed/u);
    }
  });

  it("requires a platform-generated binding reference rather than a raw command token", () => {
    expect(() => loadGatewayConfig(environment({ HUMANTHREAD_GATEWAY_BINDING_TOKEN_REF: "" })))
      .toThrow(/binding token reference/u);
    expect(() => loadGatewayConfig(environment({ HUMANTHREAD_GATEWAY_BINDING_TOKEN_REF: "x".repeat(257) })))
      .toThrow(/binding token reference/u);
  });

  it("keeps the one-time binding token in a protected local file, never the container environment", () => {
    expect(loadGatewayConfig(environment({
      HUMANTHREAD_GATEWAY_BINDING_TOKEN_FILE: "/var/lib/humanthread-gateway/binding-token",
    })).bindingTokenFile).toBe("/var/lib/humanthread-gateway/binding-token");
    expect(() => loadGatewayConfig(environment({
      HUMANTHREAD_GATEWAY_BINDING_TOKEN_FILE: "/var/lib/../binding-token",
    }))).toThrow(/binding token file/u);
  });

  it("requires a valid leader or standby role before registration", () => {
    expect(() => loadGatewayConfig(environment({ HUMANTHREAD_GATEWAY_ROLE: "" })))
      .toThrow(/role/u);
    expect(() => loadGatewayConfig(environment({ HUMANTHREAD_GATEWAY_ROLE: "primary" })))
      .toThrow(/role/u);
  });

  it("accepts a staging base path without trusting the public alias for platform API calls", () => {
    const config = loadGatewayConfig(environment({
      HUMANTHREAD_GATEWAY_PLATFORM_URL: "https://www.humanthread.cn",
      HUMANTHREAD_GATEWAY_PLATFORM_API_URL: "http://127.0.0.1:8080/ht-stage",
    }));

    expect(config.platformUrl).toBe("https://www.humanthread.cn");
    expect(config.apiBaseUrl).toBe("http://127.0.0.1:8080/ht-stage");
  });

  it("uses a configured public endpoint for platform registration instead of the container loopback", () => {
    const config = loadGatewayConfig(environment({
      HUMANTHREAD_GATEWAY_PUBLIC_ENDPOINT: "https://internal.example.com",
    }));

    expect(config.publicEndpoint).toBe("https://internal.example.com");
  });

  it("does not report a loopback endpoint when no public ingress is configured", () => {
    expect(loadGatewayConfig(environment()).publicEndpoint).toBeNull();
  });

  it("rejects invalid public endpoints before registering the gateway", () => {
    for (const publicEndpoint of [
      "http://127.0.0.1:43180",
      "https://user:password@gateway.internal",
      "https://gateway.internal/path",
      "ftp://gateway.internal",
    ]) {
      expect(() => loadGatewayConfig(environment({
        HUMANTHREAD_GATEWAY_PUBLIC_ENDPOINT: publicEndpoint,
      }))).toThrow(/public endpoint/u);
    }
  });

  it("loads private model routing from a local runtime file instead of credential-bearing environment variables", () => {
    const config = loadGatewayConfig(environment({
      HUMANTHREAD_GATEWAY_MODEL_CONFIG_FILE: "/var/lib/humanthread-gateway/model-routes.json",
    }));

    expect(config.modelConfigFile).toBe("/var/lib/humanthread-gateway/model-routes.json");
  });

  it("allows the legacy Loop execution to be disabled during smart-team cutover", () => {
    expect(loadGatewayConfig(environment()).disableLegacyLoopExecution).toBe(false);
    expect(loadGatewayConfig(environment({ HUMANTHREAD_GATEWAY_DISABLE_LEGACY_LOOP: "true" })).disableLegacyLoopExecution).toBe(true);
    expect(() => loadGatewayConfig(environment({ HUMANTHREAD_GATEWAY_DISABLE_LEGACY_LOOP: "yes" }))).toThrow(/DISABLE_LEGACY_LOOP/u);
  });

  it("allows the model relay to remain explicitly unconfigured", () => {
    expect(loadGatewayConfig(environment({ HUMANTHREAD_GATEWAY_MODEL_CONFIG_FILE: undefined })).modelConfigFile)
      .toBeNull();
  });

  it("rejects control characters in a model route file path at startup", () => {
    expect(() => loadGatewayConfig(environment({
      HUMANTHREAD_GATEWAY_MODEL_CONFIG_FILE: "/tmp/route\u0000file",
    }))).toThrow(/MODEL_CONFIG_FILE/u);
  });

  it("loads a pinned Docker or Kubernetes Worker runtime without raw credentials", () => {
    const docker = loadGatewayConfig(environment({
      HUMANTHREAD_GATEWAY_WORKER_RUNTIME: "docker",
      HUMANTHREAD_GATEWAY_WORKER_IMAGE: `registry.internal/humanthread/worker@sha256:${"b".repeat(64)}`,
      HUMANTHREAD_GATEWAY_WORKER_DATA_ROOT: "/data",
      HUMANTHREAD_GATEWAY_WORKER_DATA_VOLUME: "humanthread-data",
      HUMANTHREAD_GATEWAY_WORKER_GATEWAY_ENDPOINT: "http://humanthread-local-gateway:43180",
    }));
    expect(docker.workerRuntime).toMatchObject({
      kind: "docker",
      image: `registry.internal/humanthread/worker@sha256:${"b".repeat(64)}`,
      dataRoot: "/data",
      dataVolume: "humanthread-data",
      gatewayEndpoint: "http://humanthread-local-gateway:43180",
    });

    const kubernetes = loadGatewayConfig(environment({
      HUMANTHREAD_GATEWAY_WORKER_RUNTIME: "kubernetes",
      HUMANTHREAD_GATEWAY_WORKER_IMAGE: `harbor.internal/humanthread/worker@sha256:${"c".repeat(64)}`,
      HUMANTHREAD_GATEWAY_WORKER_DATA_ROOT: "/data",
      HUMANTHREAD_GATEWAY_WORKER_KUBERNETES_NAMESPACE: "humanthread",
      HUMANTHREAD_GATEWAY_WORKER_DATA_CLAIM: "worker-data",
      HUMANTHREAD_GATEWAY_WORKER_IMAGE_PULL_SECRET: "harbor-registry",
      HUMANTHREAD_GATEWAY_WORKER_GATEWAY_ENDPOINT: "http://humanthread-local-gateway.humanthread.svc:43180",
    }));
    expect(kubernetes.workerRuntime).toMatchObject({
      kind: "kubernetes",
      namespace: "humanthread",
      dataClaim: "worker-data",
      imagePullSecret: "harbor-registry",
      gatewayEndpoint: "http://humanthread-local-gateway.humanthread.svc:43180",
    });
  });

  it("rejects mutable Worker images and incomplete runtime configuration", () => {
    expect(() => loadGatewayConfig(environment({
      HUMANTHREAD_GATEWAY_WORKER_RUNTIME: "docker",
      HUMANTHREAD_GATEWAY_WORKER_IMAGE: "registry.internal/humanthread/worker:latest",
      HUMANTHREAD_GATEWAY_WORKER_DATA_ROOT: "/data",
      HUMANTHREAD_GATEWAY_WORKER_DATA_VOLUME: "humanthread-data",
      HUMANTHREAD_GATEWAY_WORKER_GATEWAY_ENDPOINT: "http://humanthread-local-gateway:43180",
    }))).toThrow(/worker image/u);

    expect(() => loadGatewayConfig(environment({
      HUMANTHREAD_GATEWAY_WORKER_RUNTIME: "docker",
      HUMANTHREAD_GATEWAY_WORKER_DATA_ROOT: "/data",
      HUMANTHREAD_GATEWAY_WORKER_DATA_VOLUME: "humanthread-data",
      HUMANTHREAD_GATEWAY_WORKER_GATEWAY_ENDPOINT: "http://humanthread-local-gateway:43180",
    }))).toThrow(/WORKER_IMAGE/u);

    expect(() => loadGatewayConfig(environment({
      HUMANTHREAD_GATEWAY_WORKER_RUNTIME: "kubernetes",
      HUMANTHREAD_GATEWAY_WORKER_IMAGE: `harbor.internal/humanthread/worker@sha256:${"c".repeat(64)}`,
      HUMANTHREAD_GATEWAY_WORKER_DATA_ROOT: "/data",
      HUMANTHREAD_GATEWAY_WORKER_KUBERNETES_NAMESPACE: "humanthread",
      HUMANTHREAD_GATEWAY_WORKER_DATA_CLAIM: "worker-data",
      HUMANTHREAD_GATEWAY_WORKER_IMAGE_PULL_SECRET: "Invalid Secret",
      HUMANTHREAD_GATEWAY_WORKER_GATEWAY_ENDPOINT: "http://humanthread-local-gateway.humanthread.svc:43180",
    }))).toThrow(/IMAGE_PULL_SECRET/u);
  });
});
describe("smart-team CLI config", () => {
  it("is disabled by default", () => {
    const config = loadGatewayConfig(environment());
    expect(config.smartTeam).toBeNull();
  });

  it("requires a pinned absolute CLI path and API key file when enabled", () => {
    const env = { ...environment(), HUMANTHREAD_GATEWAY_SMART_TEAM_CLI_ENABLED: "true",
      HUMANTHREAD_GATEWAY_SMART_TEAM_CLI_PATH: "/usr/local/bin/codex", HUMANTHREAD_GATEWAY_SMART_TEAM_MODEL: "gpt-5.6-terra",
      HUMANTHREAD_GATEWAY_SMART_TEAM_BASE_URL: "https://usapi.mircosoft.cn/v1", HUMANTHREAD_GATEWAY_SMART_TEAM_API_KEY_FILE: "/run/model-key" };
    expect(loadGatewayConfig(env).smartTeam).toMatchObject({ cliPath: "/usr/local/bin/codex", model: "gpt-5.6-terra", intervalMs: 30000 });
  });

  it("defaults smart-team concurrency to 2 and rejects out-of-range values", () => {
    const base = { ...environment(), HUMANTHREAD_GATEWAY_SMART_TEAM_CLI_ENABLED: "true",
      HUMANTHREAD_GATEWAY_SMART_TEAM_CLI_PATH: "/usr/local/bin/codex", HUMANTHREAD_GATEWAY_SMART_TEAM_MODEL: "gpt-5.6-terra",
      HUMANTHREAD_GATEWAY_SMART_TEAM_BASE_URL: "https://usapi.mircosoft.cn/v1", HUMANTHREAD_GATEWAY_SMART_TEAM_API_KEY_FILE: "/run/model-key" };
    // 单条尝试即整轮的上限会让「两专家并行」结构上不可能，默认必须 > 1。
    expect(loadGatewayConfig(base).smartTeam?.maxConcurrentAttempts).toBe(2);
    expect(loadGatewayConfig({ ...base, HUMANTHREAD_GATEWAY_SMART_TEAM_MAX_CONCURRENT: "4" })
      .smartTeam?.maxConcurrentAttempts).toBe(4);
    expect(() => loadGatewayConfig({ ...base, HUMANTHREAD_GATEWAY_SMART_TEAM_MAX_CONCURRENT: "0" }))
      .toThrow(/max concurrency/u);
    expect(() => loadGatewayConfig({ ...base, HUMANTHREAD_GATEWAY_SMART_TEAM_MAX_CONCURRENT: "17" }))
      .toThrow(/max concurrency/u);
  });
});
