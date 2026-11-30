import { describe, expect, it, vi } from "vitest";

import type { ModelSiteStore, ModelSiteView } from "../model/site-store";
import { handleManagementModelSitesRequest } from "./management-model-sites";

const session = {
  userId: "user-a",
  companyId: "company-a",
  haGroupId: "a".repeat(32),
  nodeId: "b".repeat(32),
};

describe("management model site HTTP", () => {
  it("requires a management session before reading sites", async () => {
    const store = modelSiteStore();
    const response = await handleManagementModelSitesRequest(
      new Request("https://gateway.example/management/model-sites?projectId=project-a"),
      { session: null, store },
    );
    expect(response.status).toBe(401);
    expect(store.list).not.toHaveBeenCalled();
  });

  it("lists redacted sites for the selected project", async () => {
    const store = modelSiteStore();
    const response = await handleManagementModelSitesRequest(
      new Request("https://gateway.example/management/model-sites?projectId=project-a"),
      { session, store },
    );
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain("Primary OpenAI");
    expect(text).not.toContain("fixture-upstream-key");
    expect(text).not.toMatch(/apiKey|authorization|ciphertext|encrypted|credentialName|"endpoint"|projectId|actorUserDigest/iu);
    expect(store.list).toHaveBeenCalledWith({ projectId: "project-a" });
  });

  it("writes a supplied upstream key through the store and never echoes it", async () => {
    const store = modelSiteStore();
    const response = await handleManagementModelSitesRequest(
      new Request("https://gateway.example/management/model-sites", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(createInput()),
      }),
      { session, store },
    );
    expect(response.status).toBe(201);
    expect(store.create).toHaveBeenCalledWith(expect.objectContaining({
      projectId: "project-a",
      apiKey: "fixture-upstream-key",
      actorUserId: "user-a",
    }));
    // 回归：management 的 upstreamSecret 不能透传给 strict 的 store.create，否则保存恒 400。
    expect(store.create.mock.calls[0]?.[0]).not.toHaveProperty("upstreamSecret");
    const text = await response.text();
    expect(text).not.toContain("fixture-upstream-key");
    expect(text).not.toMatch(/apiKey|authorization|ciphertext|encrypted|credentialName|"endpoint"|projectId|actorUserDigest/iu);
  });

  it("returns 409 for revision conflicts and 403 for a project outside the gateway", async () => {
    const store = modelSiteStore();
    vi.mocked(store.update).mockRejectedValueOnce(Object.assign(new Error("conflict"), {
      code: "model_site_version_conflict",
    }));
    const conflict = await handleManagementModelSitesRequest(
      new Request(`https://gateway.example/management/model-sites/${"c".repeat(32)}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(updateInput()),
      }),
      { session, store },
    );
    expect(conflict.status).toBe(409);

    vi.mocked(store.list).mockRejectedValueOnce(Object.assign(new Error("not bound"), {
      code: "model_site_project_not_bound",
    }));
    const forbidden = await handleManagementModelSitesRequest(
      new Request("https://gateway.example/management/model-sites?projectId=project-b"),
      { session, store },
    );
    expect(forbidden.status).toBe(403);
  });

  it.each([
    ["GET", `/management/model-sites/${"c".repeat(32)}?projectId=project-b`],
    ["PUT", `/management/model-sites/${"c".repeat(32)}`],
    ["DELETE", `/management/model-sites/${"c".repeat(32)}`],
    ["POST", `/management/model-sites/${"c".repeat(32)}/probe`],
    ["POST", `/management/model-sites/${"c".repeat(32)}/credential`],
    ["POST", `/management/model-sites/${"c".repeat(32)}/enabled`],
  ] as const)("rejects cross-project %s %s with 403", async (method, path) => {
    const store = modelSiteStore();
    for (const operation of [
      store.get,
      store.update,
      store.softDelete,
      store.rotateCredential,
      store.setEnabled,
    ]) {
      operation.mockRejectedValueOnce(Object.assign(new Error("not bound"), {
        code: "model_site_project_not_bound",
      }));
    }
    store.setEnabled.mockRejectedValue(Object.assign(new Error("not bound"), {
      code: "model_site_project_not_bound",
    }));
    store.rotateCredential.mockRejectedValue(Object.assign(new Error("not bound"), {
      code: "model_site_project_not_bound",
    }));
    store.softDelete.mockRejectedValue(Object.assign(new Error("not bound"), {
      code: "model_site_project_not_bound",
    }));
    const body = method === "GET"
      ? undefined
      : method === "DELETE"
        ? { projectId: "project-b", expectedRevision: 1 }
        : path.endsWith("/probe")
          ? { projectId: "project-b" }
          : path.endsWith("/credential")
            ? { projectId: "project-b", expectedRevision: 1, credential: "fixture-rotated" }
            : path.endsWith("/enabled")
              ? { projectId: "project-b", expectedRevision: 1, enabled: false }
              : { ...updateInput(), projectId: "project-b" };
    const response = await handleManagementModelSitesRequest(
      new Request(`https://gateway.example${path}`, {
        method,
        headers: { "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      { session, store },
    );
    expect(response.status).toBe(403);
    const text = await response.text();
    expect(text).not.toMatch(
      /fixture-upstream-key|fixture-rotated|authorization|ciphertext|encrypted/iu,
    );
    const payload = JSON.parse(text) as Record<string, unknown>;
    expect(payload).not.toHaveProperty("message");
    expect(payload).not.toHaveProperty("cause");
  });

  it.each([
    ["GET", "/management/model-sites?projectId=project-a&unexpected=true"],
    ["POST", "/management/model-sites", { ...createInput(), unexpected: true }],
    ["PUT", `/management/model-sites/${"c".repeat(32)}`, { ...updateInput(), unexpected: true }],
    ["DELETE", `/management/model-sites/${"c".repeat(32)}`, {
      projectId: "project-a",
      expectedRevision: 1,
      unexpected: true,
    }],
    ["POST", `/management/model-sites/${"c".repeat(32)}/probe`, {
      projectId: "project-a",
      unexpected: true,
    }],
    ["POST", `/management/model-sites/${"c".repeat(32)}/credential`, {
      projectId: "project-a",
      expectedRevision: 1,
      credential: "fixture-rotated",
      unexpected: true,
    }],
    ["POST", `/management/model-sites/${"c".repeat(32)}/enabled`, {
      projectId: "project-a",
      expectedRevision: 1,
      enabled: false,
      unexpected: true,
    }],
  ] as const)("rejects extra input for %s %s", async (method, path, body) => {
    const store = modelSiteStore();
    const response = await handleManagementModelSitesRequest(
      new Request(`https://gateway.example${path}`, {
        method,
        headers: { "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      { session, store },
    );
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("management_request_invalid");
  });

  it("supports probe, rotate, enable and delete actions with the authenticated actor", async () => {
    const store = modelSiteStore();
    for (const [path, method, body, expected] of [
      [`/management/model-sites/${"c".repeat(32)}/credential`, "POST", { expectedRevision: 1, projectId: "project-a", credential: "fixture-rotated" }, "rotateCredential"],
      [`/management/model-sites/${"c".repeat(32)}/enabled`, "POST", { expectedRevision: 1, projectId: "project-a", enabled: false }, "setEnabled"],
      [`/management/model-sites/${"c".repeat(32)}`, "DELETE", { expectedRevision: 1, projectId: "project-a" }, "softDelete"],
    ] as const) {
      const response = await handleManagementModelSitesRequest(
        new Request(`https://gateway.example${path}`, {
          method,
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        { session, store },
      );
      expect(response.status).toBe(200);
      expect(store[expected]).toHaveBeenCalled();
    }
  });

  it("probes the configured upstream with the stored key and records a non-secret outcome", async () => {
    const store = modelSiteStore();
    const fetch = vi.fn(async () => new Response(null, { status: 401 }));
    const response = await handleManagementModelSitesRequest(
      new Request(`https://gateway.example/management/model-sites/${"c".repeat(32)}/probe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectId: "project-a" }),
      }),
      { session, store, probeFetch: fetch as typeof globalThis.fetch },
    );

    expect(response.status).toBe(200);
    expect(fetch).toHaveBeenCalledWith(new URL("https://provider.internal/v1/models"), expect.objectContaining({
      method: "GET",
      headers: expect.objectContaining({ authorization: "Bearer fixture-upstream-key" }),
    }));
    expect(store.recordProbe).toHaveBeenCalledWith(expect.objectContaining({
      siteId: "c".repeat(32),
      projectId: "project-a",
      outcome: "authentication_failed",
      httpStatus: 401,
    }));
    expect(JSON.stringify(await response.clone().json())).not.toContain("fixture-upstream-key");
  });
});

function siteInput() {
  return {
    projectId: "project-a",
    name: "Primary OpenAI",
    provider: "openai",
    protocol: "openai_responses",
    endpoint: "https://provider.internal/v1/",
    credentialName: "MODEL_API_KEY",
    models: [{ model: "gpt-5.2", displayName: "GPT 5.2" }],
    timeoutMs: 60_000,
    maxRetries: 2,
    maxConcurrency: 8,
    priority: 10,
  };
}

function createInput() {
  return {
    ...siteInput(),
    upstreamSecret: "fixture-upstream-key",
  };
}

function updateInput() {
  return {
    projectId: "project-a",
    expectedRevision: 1,
    name: "Updated",
    models: [{ model: "gpt-5.2", displayName: "GPT 5.2" }],
    timeoutMs: 60_000,
    maxRetries: 2,
    maxConcurrency: 8,
    priority: 10,
  };
}

function modelSiteStore(): ModelSiteStore & {
  list: ReturnType<typeof vi.fn>;
  create: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
  rotateCredential: ReturnType<typeof vi.fn>;
  setEnabled: ReturnType<typeof vi.fn>;
  softDelete: ReturnType<typeof vi.fn>;
  recordProbe: ReturnType<typeof vi.fn>;
} {
  return {
    list: vi.fn(async () => [siteView()]),
    get: vi.fn(async () => siteView()),
    create: vi.fn(async () => siteView()),
    update: vi.fn(async () => siteView()),
    rotateCredential: vi.fn(async () => siteView()),
    setEnabled: vi.fn(async () => siteView()),
    softDelete: vi.fn(async () => ({ ...siteView(), status: "deleted" as const })),
    recordProbe: vi.fn(async () => siteView()),
    secretForRoute: vi.fn(async () => ({ value: "fixture-upstream-key", version: 1 })),
    listEnabledRoutes: vi.fn(async () => []),
    listAllEnabledRoutes: vi.fn(async () => []),
  };
}

function siteView(): ModelSiteView {
  return {
    siteId: "c".repeat(32),
    projectId: "project-a",
    name: "Primary OpenAI",
    provider: "openai",
    protocol: "openai_responses",
    endpointHost: "provider.internal",
    endpoint: "https://provider.internal/v1/",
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
    health: "unknown",
    configVersion: 1,
    revision: 1,
    createdAt: "2026-11-02T08:00:00.000Z",
    updatedAt: "2026-11-02T08:00:00.000Z",
    latestProbe: null,
    audit: [{
      action: "updated",
      configVersion: 1,
      actorUserDigest: "e".repeat(32),
      occurredAt: "2026-11-02T08:00:00.000Z",
    }],
  };
}

describe("management model discovery HTTP", () => {
  const discoverPath = "/management/model-sites/discover-models";
  const endpoint = "https://provider.internal/v1/";
  const discoveryJson = {
    data: [
      { id: "gpt-5.2", display_name: "GPT 5.2" },
      { id: "gpt-5.1" },
    ],
  };

  function discoverRequest(body: unknown): Request {
    return new Request(`https://gateway.example${discoverPath}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  function discoveryFetch(payload: unknown = discoveryJson, status = 200): ReturnType<typeof vi.fn> {
    return vi.fn(async () => Response.json(payload, { status }));
  }

  it("requires a management session and never calls discovery without one", async () => {
    const store = modelSiteStore();
    const fetch = discoveryFetch();
    const response = await handleManagementModelSitesRequest(
      discoverRequest({ projectId: "project-a", endpoint, protocol: "openai_responses", apiKey: "fixture-new-key" }),
      { session: null, store, discoveryFetch: fetch as unknown as typeof globalThis.fetch },
    );
    expect(response.status).toBe(401);
    expect(await response.text()).toContain("management_authentication_required");
    expect(store.list).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("discovers models with a temporary form key without persisting or echoing it", async () => {
    const store = modelSiteStore();
    const fetch = discoveryFetch();
    const response = await handleManagementModelSitesRequest(
      discoverRequest({ projectId: "project-a", endpoint, protocol: "openai_responses", apiKey: "fixture-new-key" }),
      { session, store, discoveryFetch: fetch as unknown as typeof globalThis.fetch },
    );

    expect(response.status).toBe(200);
    expect(store.list).toHaveBeenCalledWith({ projectId: "project-a" });
    expect(store.create).not.toHaveBeenCalled();
    expect(store.secretForRoute).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledWith(new URL(`${endpoint}models`), expect.objectContaining({
      method: "GET",
      redirect: "error",
      headers: expect.objectContaining({ authorization: "Bearer fixture-new-key" }),
    }));
    const text = await response.text();
    expect(text).not.toContain("fixture-new-key");
    expect(JSON.parse(text)).toEqual({
      ok: true,
      models: [
        { model: "gpt-5.1", displayName: "gpt-5.1" },
        { model: "gpt-5.2", displayName: "GPT 5.2" },
      ],
    });
  });

  it("discovers models with the saved vault credential for an existing site", async () => {
    const store = modelSiteStore();
    const fetch = discoveryFetch();
    const response = await handleManagementModelSitesRequest(
      discoverRequest({ projectId: "project-a", siteId: "c".repeat(32) }),
      { session, store, discoveryFetch: fetch as unknown as typeof globalThis.fetch },
    );

    expect(response.status).toBe(200);
    expect(store.get).toHaveBeenCalledWith({ projectId: "project-a", siteId: "c".repeat(32) });
    expect(store.secretForRoute).toHaveBeenCalledWith(expect.objectContaining({
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      projectId: "project-a",
      siteId: "c".repeat(32),
      routeId: "d".repeat(32),
      provider: "openai",
      model: "gpt-5.2",
    }));
    expect(fetch).toHaveBeenCalledWith(new URL(`${endpoint}models`), expect.objectContaining({
      headers: expect.objectContaining({ authorization: "Bearer fixture-upstream-key" }),
    }));
    const text = await response.text();
    expect(text).not.toContain("fixture-upstream-key");
    expect(JSON.parse(text)).toMatchObject({ ok: true });
  });

  it("re-pulls for an existing site with a newly supplied key without reading the vault", async () => {
    const store = modelSiteStore();
    const fetch = discoveryFetch();
    const response = await handleManagementModelSitesRequest(
      discoverRequest({ projectId: "project-a", siteId: "c".repeat(32), apiKey: "fixture-typed-key" }),
      { session, store, discoveryFetch: fetch as unknown as typeof globalThis.fetch },
    );

    expect(response.status).toBe(200);
    expect(store.secretForRoute).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledWith(new URL(`${endpoint}models`), expect.objectContaining({
      headers: expect.objectContaining({ authorization: "Bearer fixture-typed-key" }),
    }));
    expect(await response.text()).not.toContain("fixture-typed-key");
  });

  it.each([
    [401, {}, "model_discovery_authentication_failed"],
    [403, {}, "model_discovery_authentication_failed"],
    [429, {}, "model_discovery_rate_limited"],
    [500, {}, "model_discovery_unreachable"],
  ] as const)("maps upstream HTTP %i to %s", async (status, payload, code) => {
    const store = modelSiteStore();
    const fetch = vi.fn(async () => Response.json(payload, { status }));
    const response = await handleManagementModelSitesRequest(
      discoverRequest({ projectId: "project-a", siteId: "c".repeat(32) }),
      { session, store, discoveryFetch: fetch as unknown as typeof globalThis.fetch },
    );
    expect(response.status).toBe(422);
    const text = await response.text();
    expect(text).toContain(code);
    expect(text).not.toContain("fixture-upstream-key");
  });

  it("maps invalid upstream payloads, empty lists and network failures to stable codes", async () => {
    for (const [fetch, code] of [
      [vi.fn(async () => new Response("not json", { status: 200 })), "model_discovery_invalid_response"],
      [vi.fn(async () => Response.json({ data: [] })), "model_discovery_empty"],
      [vi.fn(async () => { throw new TypeError("socket closed"); }), "model_discovery_unreachable"],
    ] as const) {
      const response = await handleManagementModelSitesRequest(
        discoverRequest({ projectId: "project-a", siteId: "c".repeat(32) }),
        { session, store: modelSiteStore(), discoveryFetch: fetch as unknown as typeof globalThis.fetch },
      );
      expect(response.status).toBe(422);
      expect(await response.text()).toContain(code);
    }
  });

  it("rejects cross-project sites, unbound projects, malformed bodies and extra fields", async () => {
    const crossProject = modelSiteStore();
    crossProject.get.mockRejectedValueOnce(Object.assign(new Error("not bound"), {
      code: "model_site_project_not_bound",
    }));
    const forbidden = await handleManagementModelSitesRequest(
      discoverRequest({ projectId: "project-b", siteId: "c".repeat(32) }),
      { session, store: crossProject },
    );
    expect(forbidden.status).toBe(403);

    const unboundProject = modelSiteStore();
    unboundProject.list.mockRejectedValueOnce(Object.assign(new Error("not bound"), {
      code: "model_site_project_not_bound",
    }));
    const unbound = await handleManagementModelSitesRequest(
      discoverRequest({ projectId: "project-b", endpoint, protocol: "openai_responses", apiKey: "fixture-new-key" }),
      { session, store: unboundProject },
    );
    expect(unbound.status).toBe(403);

    for (const body of [
      { projectId: "project-a" },
      { projectId: "project-a", endpoint, protocol: "unknown", apiKey: "fixture-new-key" },
      { projectId: "project-a", endpoint, protocol: "openai_responses" },
      { projectId: "project-a", endpoint: "ftp://provider.internal/v1", protocol: "openai_responses", apiKey: "fixture-new-key" },
      { projectId: "project-a", siteId: "not-a-site-id" },
      { projectId: "project-a", siteId: "c".repeat(32), unexpected: true },
    ]) {
      const response = await handleManagementModelSitesRequest(discoverRequest(body), {
        session,
        store: modelSiteStore(),
      });
      expect(response.status).toBe(400);
      expect(await response.text()).toContain("management_request_invalid");
    }
  });

  it("returns 404 when the requested site does not exist", async () => {
    const store = modelSiteStore();
    store.get.mockResolvedValueOnce(null);
    const response = await handleManagementModelSitesRequest(
      discoverRequest({ projectId: "project-a", siteId: "c".repeat(32) }),
      { session, store },
    );
    expect(response.status).toBe(404);
    expect(await response.text()).toContain("model_site_not_found");
  });
});
