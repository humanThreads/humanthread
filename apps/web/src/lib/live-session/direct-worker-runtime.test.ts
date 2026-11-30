import { describe, expect, it, vi } from "vitest";

import { resolveDirectWorkerRuntime } from "./direct-worker-runtime";

const project = { ownerType: "company" as const, ownerUserId: null, companyId: "company_1" };
const modelSecret = {
  id: "a".repeat(32),
  endpoint: "https://model.example.com/v1",
  apiKeyReference: "a".repeat(32),
  apiKey: "model-key",
};

describe("direct Worker runtime", () => {
  it("resolves the project task-development Worker model configuration", async () => {
    const loadProject = vi.fn().mockResolvedValue({
      ownerType: "company",
      ownerUserId: null,
      companyId: "company_1",
    });
    const loadBinding = vi.fn().mockResolvedValue({
      workerStageConfigurations: {
        develop: {
          siteId: "a".repeat(32),
          model: "gpt-5.6-sol",
          reasoningEffort: "high",
        },
      },
    });
    const resolveModelSiteSecret = vi.fn().mockResolvedValue({
      id: "a".repeat(32),
      endpoint: "https://model.example.com/v1",
      apiKeyReference: "a".repeat(32),
      apiKey: "model-key",
    });

    await expect(resolveDirectWorkerRuntime("project_1", {
      loadProject,
      loadBinding,
      resolveModelSiteSecret,
    })).resolves.toEqual({
      provider: "codex",
      endpoint: "https://model.example.com/v1",
      apiKey: "model-key",
      model: "gpt-5.6-sol",
      reasoningEffort: "high",
    });
    expect(loadBinding).toHaveBeenCalledWith("project_1");
    expect(resolveModelSiteSecret).toHaveBeenCalledWith({
      scope: { ownerType: "company", ownerUserId: null, companyId: "company_1" },
      siteId: "a".repeat(32),
    });
  });

  it("fails with a stable reason when the project has no Worker model configuration", async () => {
    await expect(resolveDirectWorkerRuntime("project_1", {
      loadProject: vi.fn().mockResolvedValue({
        ownerType: "company",
        ownerUserId: null,
        companyId: "company_1",
      }),
      loadBinding: vi.fn().mockResolvedValue(null),
      resolveModelSiteSecret: vi.fn(),
    })).rejects.toMatchObject({ code: "worker_direct_runtime_missing" });
  });
});

describe("Direct worker runtime model selection", () => {
  it("keeps an explicit provider ahead of a Codex project default", async () => {
    const resolveModelSiteSecret = vi.fn(async () => ({
      id: "b".repeat(32),
      provider: "deepseek" as const,
      endpoint: "https://selected.example.com",
      apiKeyReference: "b".repeat(32),
      apiKey: "selected-key",
    }));

    const runtime = await resolveDirectWorkerRuntime(
      "project_1",
      {
        loadProject: async () => ({ ownerType: "company", ownerUserId: null, companyId: "company_1" }),
        loadBinding: async () => ({
          workerStageConfigurations: {
            develop: { provider: "codex", siteId: "a".repeat(32), model: "default-model", reasoningEffort: "high" },
          },
        }),
        resolveModelSiteSecret,
      },
      { provider: "deepseek", siteId: "b".repeat(32), model: "deepseek-chat", reasoningEffort: "medium" },
    );

    expect(runtime).toMatchObject({ provider: "deepseek", model: "deepseek-chat" });
    expect(resolveModelSiteSecret).toHaveBeenCalledWith(expect.objectContaining({ siteId: "b".repeat(32) }));
  });

  it("prefers the session-level selection over the project default", async () => {
    const resolveModelSiteSecret = vi.fn(async () => ({
      id: "b".repeat(32),
      endpoint: "https://selected.example.com",
      apiKeyReference: "b".repeat(32),
      apiKey: "selected-key",
    }));

    const runtime = await resolveDirectWorkerRuntime(
      "project_1",
      {
        loadProject: async () => ({ ownerType: "company", ownerUserId: null, companyId: "company_1" }),
        loadBinding: async () => ({
          workerStageConfigurations: {
            "agent-action-6": { siteId: "a".repeat(32), model: "default-model", reasoningEffort: "high" },
          },
        }),
        resolveModelSiteSecret,
      },
      { siteId: "b".repeat(32), model: "selected-model", reasoningEffort: "medium" },
    );

    expect(runtime).toEqual({
      provider: "codex",
      endpoint: "https://selected.example.com",
      apiKey: "selected-key",
      model: "selected-model",
      reasoningEffort: "medium",
    });
    expect(resolveModelSiteSecret).toHaveBeenCalledWith(expect.objectContaining({ siteId: "b".repeat(32) }));
  });

  it("falls back to the project default when no selection is given", async () => {
    const runtime = await resolveDirectWorkerRuntime("project_1", {
      loadProject: async () => ({ ownerType: "company", ownerUserId: null, companyId: "company_1" }),
      loadBinding: async () => ({
        workerStageConfigurations: {
          "agent-action-6": { siteId: "a".repeat(32), model: "default-model", reasoningEffort: "high" },
        },
      }),
      resolveModelSiteSecret: async () => ({
        id: "a".repeat(32),
        endpoint: "https://default.example.com",
        apiKeyReference: "a".repeat(32),
        apiKey: "default-key",
      }),
    }, null);

    expect(runtime.model).toBe("default-model");
  });

  it("fails closed when the selected provider does not match the configured model site", async () => {
    await expect(resolveDirectWorkerRuntime("project_1", {
      loadProject: async () => ({ ownerType: "company", ownerUserId: null, companyId: "company_1" }),
      loadBinding: async () => ({
        workerStageConfigurations: {
          develop: {
            provider: "deepseek",
            siteId: "a".repeat(32),
            model: "deepseek-chat",
            reasoningEffort: "high",
          },
        },
      }),
      resolveModelSiteSecret: async () => ({
        id: "a".repeat(32),
        provider: "claude",
        endpoint: "https://claude.example.com",
        apiKeyReference: "a".repeat(32),
        apiKey: "claude-key",
      }),
    } as never, null)).rejects.toMatchObject({ code: "worker_direct_provider_mismatch" });
  });

  it("orders stages by key so the default does not depend on object iteration order", async () => {
    const runtime = await resolveDirectWorkerRuntime("project_1", {
      loadProject: async () => ({ ownerType: "company", ownerUserId: null, companyId: "company_1" }),
      loadBinding: async () => ({
        workerStageConfigurations: {
          zeta: { siteId: "a".repeat(32), model: "later", reasoningEffort: "low" },
          alpha: { siteId: "a".repeat(32), model: "earlier", reasoningEffort: "high" },
        },
      }),
      resolveModelSiteSecret: async () => ({
        id: "a".repeat(32),
        endpoint: "https://default.example.com",
        apiKeyReference: "a".repeat(32),
        apiKey: "key",
      }),
    }, null);

    expect(runtime.model).toBe("earlier");
  });
});

describe("Direct worker runtime with an explicit selection and no stage config", () => {
  it("resolves the selection without consulting the project stages", async () => {
    const loadBinding = vi.fn().mockResolvedValue({ workerStageConfigurations: null });
    const runtime = await resolveDirectWorkerRuntime("project_1", {
      loadProject: async () => ({ ownerType: "company", ownerUserId: null, companyId: "company_1" }),
      loadBinding,
      resolveModelSiteSecret: async () => ({
        id: "b".repeat(32),
        endpoint: "https://selected.example.com",
        apiKeyReference: "b".repeat(32),
        apiKey: "selected-key",
      }),
    }, { siteId: "b".repeat(32), model: "picked", reasoningEffort: "low" });

    expect(runtime.model).toBe("picked");
    expect(loadBinding).toHaveBeenCalled();
  });
});

describe("Direct worker runtime project MCP", () => {
  it("includes enabled project MCP servers and their secret values in the direct session runtime", async () => {
    const resolveProjectEnvironmentSecrets = vi.fn().mockResolvedValue({
      HT_MCP_LENS_TOKEN: "mcp-secret-value",
    });
    const runtime = await resolveDirectWorkerRuntime("project_1", {
      loadProject: async () => project,
      loadBinding: async () => ({
        workerStageConfigurations: {
          develop: { siteId: "a".repeat(32), model: "default-model", reasoningEffort: "high" },
        },
      }),
      loadProjectMcp: async () => ({
        schemaVersion: 1,
        servers: [{
          id: "a".repeat(32),
          name: "lens",
          enabled: true,
          transport: "streamable_http",
          url: "http://lens.internal/mcp",
          authMode: "bearer",
          bearerTokenRef: "HT_MCP_LENS_TOKEN",
          headers: [],
          startupTimeoutSec: 30,
          toolTimeoutSec: 300,
          enabledTools: [],
          disabledTools: [],
        }],
      }),
      resolveProjectEnvironmentSecrets,
      resolveModelSiteSecret: async () => modelSecret,
    });

    expect(runtime.projectMcpServers).toEqual([
      expect.objectContaining({ name: "lens", bearerTokenEnvVar: "HT_MCP_LENS_TOKEN" }),
    ]);
    expect(runtime.projectMcpEnvironment).toEqual({ HT_MCP_LENS_TOKEN: "mcp-secret-value" });
    expect(resolveProjectEnvironmentSecrets).toHaveBeenCalledWith({ projectId: "project_1", names: ["HT_MCP_LENS_TOKEN"] });
  });

  it("fails closed when an enabled project MCP server references a missing secret", async () => {
    await expect(resolveDirectWorkerRuntime("project_1", {
      loadProject: async () => project,
      loadBinding: async () => ({
        workerStageConfigurations: {
          develop: { siteId: "a".repeat(32), model: "default-model", reasoningEffort: "high" },
        },
      }),
      loadProjectMcp: async () => ({
        schemaVersion: 1,
        servers: [{
          id: "a".repeat(32),
          name: "lens",
          enabled: true,
          transport: "streamable_http",
          url: "http://lens.internal/mcp",
          authMode: "bearer",
          bearerTokenRef: "HT_MCP_LENS_TOKEN",
          headers: [],
          startupTimeoutSec: 30,
          toolTimeoutSec: 300,
          enabledTools: [],
          disabledTools: [],
        }],
      }),
      resolveProjectEnvironmentSecrets: async () => ({}),
      resolveModelSiteSecret: async () => modelSecret,
    })).rejects.toMatchObject({ code: "mcp_secret_missing" });
  });
});
