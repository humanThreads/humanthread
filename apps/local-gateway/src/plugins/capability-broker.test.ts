import { describe, expect, it, vi } from "vitest";

import {
  brokerPluginCapability,
  type PluginCapabilityRequest,
} from "./capability-broker";

const request: PluginCapabilityRequest = {
  pluginId: "io.humanthread.fixture@1.0.0",
  taskId: "task-a",
  capability: "credential.use",
  credential: "GIT_TOKEN",
  request: { operation: "git.fetch", parameters: { remote: "origin" } },
  inheritedEnvironment: { GIT_TOKEN: "fixture-inherited-value", PATH: "/usr/bin" },
};

describe("plugin capability broker", () => {
  it("rejects inherited Worker environment and undeclared network access", async () => {
    const invoke = vi.fn(async () => ({ ok: true }));
    await expect(brokerPluginCapability(request, {
      grantedCredentials: ["GIT_TOKEN"],
      invoke,
    })).resolves.toMatchObject({ code: "plugin_environment_forbidden" });
    await expect(brokerPluginCapability({
      ...request,
      inheritedEnvironment: {},
      request: { operation: "http.fetch", url: "https://unknown.example" },
    }, {
      grantedCredentials: ["GIT_TOKEN"],
      invoke,
    })).resolves.toMatchObject({ code: "plugin_network_forbidden" });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("brokers one declared credential without returning it or another secret", async () => {
    const invoked = vi.fn(async (input) => ({
      ok: true,
      value: input.credential === "GIT_TOKEN" ? "fixture-vault-value" : "fixture-other-value",
    }));
    const result = await brokerPluginCapability({ ...request, inheritedEnvironment: {} }, {
      grantedCredentials: ["GIT_TOKEN"],
      invoke: invoked,
    });

    expect(invoked).toHaveBeenCalledWith(expect.objectContaining({
      credential: "GIT_TOKEN",
      taskId: "task-a",
    }));
    expect(JSON.stringify(result)).not.toContain("fixture-vault-value");
    expect(JSON.stringify(result)).not.toContain("fixture-other-value");
    expect(JSON.stringify(result)).not.toContain("PATH");
  });

  it("rejects a credential outside the plugin manifest and task grant", async () => {
    await expect(brokerPluginCapability({ ...request, inheritedEnvironment: {}, credential: "DB_PASSWORD" }, {
      grantedCredentials: ["GIT_TOKEN"],
      invoke: vi.fn(),
    })).resolves.toMatchObject({ code: "plugin_credential_forbidden" });
  });

  it("rejects a request whose plugin manifest did not declare the exact credential slot", async () => {
    await expect(brokerPluginCapability({
      ...request,
      inheritedEnvironment: {},
      credential: "DB_PASSWORD",
    }, {
      grantedCredentials: ["GIT_TOKEN", "DB_PASSWORD"],
      declaredCredentials: ["GIT_TOKEN"],
      invoke: vi.fn(),
    })).resolves.toMatchObject({ code: "plugin_credential_scope_mismatch" });
  });
});
