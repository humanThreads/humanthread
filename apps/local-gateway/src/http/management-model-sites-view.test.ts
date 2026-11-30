import { describe, expect, it, vi } from "vitest";

import type { ProjectBindingStore } from "../model/project-bindings";
import type { ModelSiteStore, ModelSiteView } from "../model/site-store";
import { loadManagementModelSitesView } from "./management-model-sites-view";

describe("management model sites page view", () => {
  it("loads only the selected project's redacted sites", async () => {
    const projects = [
      { projectId: "project-a", name: "交付平台", configVersion: 1 },
      { projectId: "project-b", name: "内容平台", configVersion: 1 },
    ];
    const projectBindings = {
      list: vi.fn(async () => projects),
    } as unknown as ProjectBindingStore;
    const modelSites = {
      list: vi.fn(async () => [siteView()]),
    } as unknown as ModelSiteStore;

    const view = await loadManagementModelSitesView({
      projectBindings,
      modelSites,
      selectedProjectId: "project-b",
      mayMutate: true,
    });

    expect(modelSites.list).toHaveBeenCalledWith({ projectId: "project-b" });
    expect(view).toMatchObject({
      selectedProjectId: "project-b",
      projects: [
        { projectId: "project-a", binding: "active", siteCount: 0 },
        { projectId: "project-b", binding: "active", siteCount: 1 },
      ],
      sites: [{
        siteId: "c".repeat(32),
        endpointHost: "provider.internal",
        credentialVersion: 1,
        routeCount: 1,
        timeoutMs: 60_000,
        maxRetries: 2,
        maxConcurrency: 8,
        priority: 10,
        audit: [{
          action: "rotated",
          configVersion: 2,
          occurredAt: "2026-11-02T08:05:00.000Z",
        }],
      }],
    });
    expect(JSON.stringify(view)).not.toMatch(/fixture-upstream-key|apiKey|authorization|ciphertext|encrypted/iu);
  });

  it("does not query or render site ownership when the session cannot administer the gateway", async () => {
    const projectBindings = {
      list: vi.fn(async () => [{ projectId: "project-a", name: "交付平台", configVersion: 1 }]),
    } as unknown as ProjectBindingStore;
    const modelSites = {
      list: vi.fn(),
    } as unknown as ModelSiteStore;

    await expect(loadManagementModelSitesView({
      projectBindings,
      modelSites,
      selectedProjectId: "project-a",
      mayMutate: false,
    })).resolves.toEqual({ projects: [], selectedProjectId: null, sites: [] });
    expect(modelSites.list).not.toHaveBeenCalled();
  });
});

function siteView(): ModelSiteView {
  return {
    siteId: "c".repeat(32),
    projectId: "project-b",
    name: "Primary OpenAI",
    provider: "openai",
    protocol: "openai_responses",
    endpointHost: "provider.internal",
    credentialName: "MODEL_API_KEY",
    credentialVersion: 1,
    models: [{ model: "gpt-5.2", displayName: "GPT 5.2" }],
    routes: [{
      routeId: "d".repeat(32),
      model: "gpt-5.2",
      displayName: "GPT 5.2",
      priority: 10,
      sameModelCompatible: false,
      enabled: true,
      routeVersion: 1,
    }],
    timeoutMs: 60_000,
    maxRetries: 2,
    maxConcurrency: 8,
    priority: 10,
    status: "enabled",
    health: "healthy",
    configVersion: 1,
    revision: 1,
    createdAt: "2026-11-02T08:00:00.000Z",
    updatedAt: "2026-11-02T08:00:00.000Z",
    latestProbe: {
      outcome: "healthy",
      httpStatus: 200,
      latencyMs: 42,
      errorCode: null,
      checkedAt: "2026-11-02T08:00:00.000Z",
    },
    audit: [{
      action: "rotated",
      configVersion: 2,
      actorUserDigest: "e".repeat(32),
      occurredAt: "2026-11-02T08:05:00.000Z",
    }],
  };
}
