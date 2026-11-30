import { z } from "zod";

import type { ModelSiteStore, ModelSiteView } from "../model/site-store";
import { probeModelSite } from "../model/site-probe";
import { discoverModels, type DiscoveredModel } from "../model/discovery";

const NO_STORE = { "cache-control": "no-store" } as const;
const projectQuerySchema = z.object({
  projectId: z.string().trim().min(1).max(191),
}).strict();
const revisionSchema = z.object({
  projectId: z.string().trim().min(1).max(191),
  expectedRevision: z.number().int().positive(),
}).strict();
const modelSchema = z.object({
  model: z.string().trim().min(1).max(191),
  displayName: z.string().trim().min(1).max(191),
}).strict();
const siteValuesSchema = z.object({
  name: z.string().trim().min(1).max(191),
  models: z.array(modelSchema).min(1).max(1_000),
  timeoutMs: z.number().int().min(100).max(600_000),
  maxRetries: z.number().int().min(0).max(10),
  maxConcurrency: z.number().int().min(1).max(10_000),
  priority: z.number().int().nonnegative(),
}).strict();
const createSchema = siteValuesSchema.extend({
  projectId: z.string().trim().min(1).max(191),
  provider: z.string().trim().min(1).max(64),
  protocol: z.enum(["openai_responses", "anthropic_messages"]),
  endpoint: z.url().max(2_048),
  credentialName: z.string().trim().min(1).max(191),
  upstreamSecret: z.string().min(1).max(1_048_576),
}).strict();
const updateSchema = siteValuesSchema.extend({
  projectId: z.string().trim().min(1).max(191),
  expectedRevision: z.number().int().positive(),
}).strict();
const credentialSchema = revisionSchema.extend({
  credential: z.string().min(1).max(1_048_576),
}).strict();
const enabledSchema = revisionSchema.extend({ enabled: z.boolean() }).strict();
const probeSchema = z.object({
  projectId: z.string().trim().min(1).max(191),
}).strict();
const discoveryTimeoutSchema = z.number().int().min(1_000).max(30_000);
const discoveryEndpointSchema = z.string().trim().max(2_048).refine((value) => {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password;
  } catch {
    return false;
  }
});
const discoveryTempKeySchema = z.object({
  projectId: z.string().trim().min(1).max(191),
  endpoint: discoveryEndpointSchema,
  protocol: z.enum(["openai_responses", "anthropic_messages"]),
  apiKey: z.string().min(1).max(1_048_576),
  timeoutMs: discoveryTimeoutSchema.optional(),
}).strict();
const discoveryStoredKeySchema = z.object({
  projectId: z.string().trim().min(1).max(191),
  siteId: z.string().regex(/^[a-f0-9]{32}$/u),
  apiKey: z.string().min(1).max(1_048_576).optional(),
  timeoutMs: discoveryTimeoutSchema.optional(),
}).strict();
const discoverySchema = z.union([discoveryStoredKeySchema, discoveryTempKeySchema]);

export interface ManagementModelSiteSession {
  userId: string;
  companyId: string;
  haGroupId: string;
  nodeId: string;
}

export async function handleManagementModelSitesRequest(
  request: Request,
  dependencies: {
    session: ManagementModelSiteSession | null;
    store: ModelSiteStore;
    probeFetch?: typeof fetch;
    discoveryFetch?: typeof fetch;
    onChanged?: (input: { siteId: string; reason: "created" | "updated" | "rotated" | "enabled" | "disabled" | "deleted" }) => Promise<void>;
  },
): Promise<Response> {
  const session = dependencies.session;
  if (!session) return failure(401, "management_authentication_required");
  const url = new URL(request.url);
  const path = url.pathname;
  try {
    if (path === "/management/model-sites") {
      if (request.method === "GET") {
        const query = projectQuerySchema.parse(projectQuery(url));
        const sites = await dependencies.store.list(query);
        return Response.json({ sites: sites.map(redactSite) }, { headers: NO_STORE });
      }
      if (request.method === "POST") {
        const body = createSchema.parse(await request.json());
        // store.create 是 strict schema：upstreamSecret 只是管理面字段，不能透传。
        const { upstreamSecret, ...siteInput } = body;
        const site = await dependencies.store.create({
          ...siteInput,
          apiKey: upstreamSecret,
          actorUserId: session.userId,
        });
        await dependencies.onChanged?.({ siteId: site.siteId, reason: "created" });
        return Response.json({ site: redactSite(site) }, { status: 201, headers: NO_STORE });
      }
      return failure(405, "method_not_allowed");
    }

    if (path === "/management/model-sites/discover-models") {
      if (request.method !== "POST") return failure(405, "method_not_allowed");
      const body = discoverySchema.parse(await request.json());
      const models = await discoverForRequest(body, {
        session,
        store: dependencies.store,
        ...(dependencies.discoveryFetch ? { discoveryFetch: dependencies.discoveryFetch } : {}),
      });
      return Response.json({ ok: true, models }, { headers: NO_STORE });
    }

    const baseMatch = /^\/management\/model-sites\/([a-f0-9]{32})$/u.exec(path);
    if (baseMatch) {
      const siteId = baseMatch[1]!;
      if (request.method === "GET") {
        const query = projectQuerySchema.parse(projectQuery(url));
        const site = await dependencies.store.get({ ...query, siteId });
        return site
          ? Response.json({ site: redactSite(site) }, { headers: NO_STORE })
          : failure(404, "model_site_not_found");
      }
      if (request.method === "PUT") {
        const body = updateSchema.parse(await request.json());
        const site = await dependencies.store.update({
          ...body,
          siteId,
          actorUserId: session.userId,
        });
        await dependencies.onChanged?.({ siteId: site.siteId, reason: "updated" });
        return Response.json({ site: redactSite(site) }, { headers: NO_STORE });
      }
      if (request.method === "DELETE") {
        const body = revisionSchema.parse(await request.json());
        const site = await dependencies.store.softDelete({
          ...body,
          siteId,
          actorUserId: session.userId,
        });
        await dependencies.onChanged?.({ siteId: site.siteId, reason: "deleted" });
        return Response.json({ site: redactSite(site) }, { headers: NO_STORE });
      }
      return failure(405, "method_not_allowed");
    }

    const actionMatch = /^\/management\/model-sites\/([a-f0-9]{32})\/(probe|credential|enabled)$/u.exec(path);
    if (actionMatch && request.method === "POST") {
      const siteId = actionMatch[1]!;
      if (actionMatch[2] === "probe") {
        const body = probeSchema.parse(await request.json());
        const existing = await dependencies.store.get({ siteId, projectId: body.projectId });
        if (!existing) return failure(404, "model_site_not_found");
        if (existing.status !== "enabled" || existing.routes.length === 0) {
          return failure(409, "model_site_not_probeable");
        }
        const route = existing.routes.find((candidate) => candidate.enabled) ?? existing.routes[0]!;
        const secret = await dependencies.store.secretForRoute({
          companyId: session.companyId,
          haGroupId: session.haGroupId,
          projectId: body.projectId,
          siteId,
          routeId: route.routeId,
          routeVersion: route.routeVersion,
          provider: existing.provider,
          model: route.model,
        });
        const result = await probeModelSite({
          endpoint: existing.endpoint,
          protocol: existing.protocol,
          apiKey: secret.value,
          model: route.model,
          timeoutMs: existing.timeoutMs,
          ...(dependencies.probeFetch ? { fetch: dependencies.probeFetch } : {}),
        });
        const site = await dependencies.store.recordProbe({
          siteId,
          projectId: body.projectId,
          configVersion: existing.configVersion,
          outcome: result.outcome,
          latencyMs: result.latencyMs,
          ...(result.httpStatus === null ? {} : { httpStatus: result.httpStatus }),
          ...(result.errorCode === null ? {} : { errorCode: result.errorCode }),
        });
        return Response.json({ site: redactSite(site) }, { headers: NO_STORE });
      }
      if (actionMatch[2] === "credential") {
        const body = credentialSchema.parse(await request.json());
        const site = await dependencies.store.rotateCredential({
          projectId: body.projectId,
          expectedRevision: body.expectedRevision,
          apiKey: body.credential,
          siteId,
          actorUserId: session.userId,
        });
        await dependencies.onChanged?.({ siteId: site.siteId, reason: "rotated" });
        return Response.json({ site: redactSite(site) }, { headers: NO_STORE });
      }
      const body = enabledSchema.parse(await request.json());
      const site = await dependencies.store.setEnabled({
        ...body,
        siteId,
        actorUserId: session.userId,
      });
      await dependencies.onChanged?.({
        siteId: site.siteId,
        reason: body.enabled ? "enabled" : "disabled",
      });
      return Response.json({ site: redactSite(site) }, { headers: NO_STORE });
    }
    return failure(404, "not_found");
  } catch (error) {
    if (error instanceof z.ZodError) return failure(400, "management_request_invalid");
    const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code
      : "management_request_invalid";
    const status = code === "model_site_credential_in_use" ? 409
      : code.includes("version_conflict") ? 409
      : code === "model_discovery_invalid_request" ? 400
      : code.startsWith("model_discovery_") ? 422
      : code === "model_site_project_not_bound"
        || code === "model_site_project_binding_mismatch"
        || code === "model_route_scope_mismatch" ? 403
        : code === "model_site_not_found" ? 404
          : 400;
    // 只记录稳定错误码与动作，便于线上定位“保存失败”而不会写入密钥或请求体。
    process.stdout.write(`model_site_request_failed method=${request.method} status=${status} code=${code}\n`);
    return failure(status, code);
  }
}

async function discoverForRequest(
  body: z.infer<typeof discoverySchema>,
  dependencies: {
    session: ManagementModelSiteSession;
    store: ModelSiteStore;
    discoveryFetch?: typeof fetch;
  },
): Promise<DiscoveredModel[]> {
  const fetchImpl = dependencies.discoveryFetch ?? fetch;
  if ("siteId" in body) {
    const site = await dependencies.store.get({ projectId: body.projectId, siteId: body.siteId });
    if (!site) throw Object.assign(new Error("model_site_not_found"), { code: "model_site_not_found" });
    const route = site.routes.find((candidate) => candidate.enabled) ?? site.routes[0];
    if (!route) {
      throw Object.assign(new Error("model_discovery_invalid_request"), {
        code: "model_discovery_invalid_request",
      });
    }
    const apiKey = body.apiKey ?? (await dependencies.store.secretForRoute({
      companyId: dependencies.session.companyId,
      haGroupId: dependencies.session.haGroupId,
      projectId: site.projectId,
      siteId: site.siteId,
      routeId: route.routeId,
      routeVersion: route.routeVersion,
      provider: site.provider,
      model: route.model,
    })).value;
    const result = await discoverModels({
      endpoint: site.endpoint,
      protocol: site.protocol,
      apiKey,
      ...(body.timeoutMs === undefined ? {} : { timeoutMs: body.timeoutMs }),
      fetchImpl,
    });
    return result.models;
  }

  // 新建场景没有站点记录：先让 store 校验 projectId 属于当前网关作用域（未绑定会抛错 → 403）。
  await dependencies.store.list({ projectId: body.projectId });
  const result = await discoverModels({
    endpoint: body.endpoint,
    protocol: body.protocol,
    apiKey: body.apiKey,
    ...(body.timeoutMs === undefined ? {} : { timeoutMs: body.timeoutMs }),
    fetchImpl,
  });
  return result.models;
}

function failure(status: number, errorCode: string): Response {
  return Response.json({ ok: false, errorCode }, { status, headers: NO_STORE });
}

function projectQuery(url: URL): Record<string, string | null> {
  const values = [...url.searchParams.keys()];
  if (values.some((name) => name !== "projectId") || values.filter((name) => name === "projectId").length > 1) {
    throw new z.ZodError([]);
  }
  return { projectId: url.searchParams.get("projectId") };
}

function redactSite(site: ModelSiteView) {
  return {
    siteId: site.siteId,
    name: site.name,
    provider: site.provider,
    protocol: site.protocol,
    endpointHost: site.endpointHost,
    credentialVersion: site.credentialVersion,
    models: site.models.map(({ model, displayName }) => ({ model, displayName })),
    routes: site.routes.map((route) => ({
      routeId: route.routeId,
      model: route.model,
      displayName: route.displayName,
      priority: route.priority,
      enabled: route.enabled,
      routeVersion: route.routeVersion,
    })),
    timeoutMs: site.timeoutMs,
    maxRetries: site.maxRetries,
    maxConcurrency: site.maxConcurrency,
    priority: site.priority,
    status: site.status,
    health: site.health,
    configVersion: site.configVersion,
    revision: site.revision,
    createdAt: site.createdAt,
    updatedAt: site.updatedAt,
    latestProbe: site.latestProbe,
    audit: site.audit.map(({ action, configVersion, occurredAt }) => ({
      action,
      configVersion,
      occurredAt,
    })),
  };
}
