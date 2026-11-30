import type { KeyObject } from "node:crypto";
import { z } from "zod";

import type { GatewayWorkerRuntimeConfig } from "../config";
import {
  attestLaunchTicket,
  consumeLaunchTicket,
  type LaunchTicketStore,
} from "./launch-ticket";
import {
  MANAGEMENT_SESSION_COOKIE,
  type ManagementSessionStore,
} from "./management-session";
import type { GatewaySettingsStore } from "./store";
import {
  selectWorkerImageVersion,
  type WorkerImageCatalogSource,
} from "../version/worker-image-catalog";

const NO_STORE = { "cache-control": "no-store" } as const;

const ticketSchema = z.object({ ticket: z.string().min(1).max(4_096) }).strict();
const runtimeSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("docker"),
    image: z.string().min(1).max(2_048),
    dataRoot: z.string().min(1).max(4_096),
    dataVolume: z.string().min(1).max(191),
    gatewayEndpoint: z.string().min(1).max(2_048),
  }).strict(),
  z.object({
    kind: z.literal("kubernetes"),
    image: z.string().min(1).max(2_048),
    dataRoot: z.string().min(1).max(4_096),
    namespace: z.string().min(1).max(191),
    dataClaim: z.string().min(1).max(191),
    imagePullSecret: z.string().min(1).max(191).nullable(),
    // 历史日志共享 PVC：可不填（不挂 /logs），填了就必须是合法 K8s 名。
    logsClaim: z.string().min(1).max(191).nullable().optional(),
    gatewayEndpoint: z.string().min(1).max(2_048),
  }).strict(),
]);
const saveSchema = z.object({
  expectedVersion: z.number().int().nonnegative(),
  workerRuntime: runtimeSchema,
  workerImageVersionId: z.string().regex(/^[a-f0-9]{32}$/u),
  modelAliases: z.array(z.string()).max(200),
  residentSlots: z.number().int().min(1).max(1_024),
  elasticLimit: z.number().int().min(0).max(1_024),
}).strict();
const workerImageSelectionSchema = z.object({
  expectedVersion: z.number().int().nonnegative(),
  workerImageVersionId: z.string().regex(/^[a-f0-9]{32}$/u),
}).strict();

export interface ManagementHttpDependencies {
  platformPublicKey: KeyObject;
  gatewayPublicKey: KeyObject;
  gatewayPrivateKey: KeyObject;
  scope: {
    companyId: string;
    haGroupId: string;
    nodeId: string;
  };
  ticketStore: LaunchTicketStore;
  sessionStore: ManagementSessionStore;
  settings: GatewaySettingsStore;
  workerImages: () => Promise<WorkerImageCatalogSource[]>;
  fallbackWorkerRuntime?: import("../config").GatewayWorkerRuntimeConfig | null;
  now: () => Date;
  ticketClock: () => Date;
}

export type ManagementSettingsDependencies = Pick<
  ManagementHttpDependencies,
  "scope" | "sessionStore" | "settings" | "workerImages" | "fallbackWorkerRuntime" | "now"
>;

export interface ManagementHttpContext {
  session: {
    userId: string;
    companyId: string;
    haGroupId: string;
    nodeId: string;
  };
}

export function readManagementSession(
  request: Request,
  dependencies: Pick<ManagementHttpDependencies, "scope" | "sessionStore" | "now">,
): ManagementHttpContext["session"] | null {
  const token = cookieValue(request.headers.get("cookie"), MANAGEMENT_SESSION_COOKIE);
  if (!token) return null;
  const session = dependencies.sessionStore.resolve(token, dependencies.now());
  if (!session || session.companyId !== dependencies.scope.companyId
    || session.haGroupId !== dependencies.scope.haGroupId
    || session.nodeId !== dependencies.scope.nodeId) return null;
  return {
    userId: session.userId,
    companyId: session.companyId,
    haGroupId: session.haGroupId,
    nodeId: session.nodeId,
  };
}

export async function handleManagementHttpRequest(
  request: Request,
  dependencies: ManagementHttpDependencies,
): Promise<Response> {
  const url = new URL(request.url);
  try {
    if (request.method === "POST" && url.pathname === "/management/session") {
      const input = ticketSchema.parse(await request.json());
      let ticket: string;
      try {
        ticket = attestLaunchTicket(input.ticket, dependencies.gatewayPrivateKey);
      } catch {
        return failure(401, "launch_ticket_invalid", "管理入口票据无效或已过期");
      }
      const consumed = consumeLaunchTicket({
        ticket,
        platformPublicKey: dependencies.platformPublicKey,
        gatewayPublicKey: dependencies.gatewayPublicKey,
        store: dependencies.ticketStore,
        ...dependencies.scope,
        purpose: "admin",
        now: dependencies.now(),
        clock: dependencies.ticketClock,
      });
      if (!consumed.ok) return failure(401, consumed.code, "管理入口票据无效或已过期");
      const token = dependencies.sessionStore.create({
        userId: consumed.claims.userId,
        ...dependencies.scope,
      }, dependencies.now());
      const path = managementLaunchPath(consumed.claims.path);
      return Response.json({ ok: true, path, settings: dependencies.settings.read({ fallback: fallback() }) }, {
        status: 201,
        headers: {
          ...NO_STORE,
          "expose-set-cookie": "management-session",
          "set-cookie": `${MANAGEMENT_SESSION_COOKIE}=${encodeURIComponent(token)}; Max-Age=1800; Path=/; HttpOnly;${secureCookie(request)} SameSite=Strict`,
        },
      });
    }

    if (url.pathname === "/management/settings") {
      return handleManagementSettingsRequest(request, dependencies);
    }
    if (url.pathname === "/management/worker-image") {
      return handleWorkerImageSelectionRequest(request, dependencies);
    }
    return failure(404, "not_found", "管理接口不存在");
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code
      : "management_request_invalid";
    return failure(code.includes("version_conflict") ? 409 : 400, code, "管理请求无效");
  }
}

export async function handleWorkerImageSelectionRequest(
  request: Request,
  dependencies: ManagementSettingsDependencies,
): Promise<Response> {
  try {
    if (request.method !== "PUT") return failure(405, "method_not_allowed", "管理请求方法不支持");
    const session = authenticate(request, dependencies);
    if (!session) return failure(401, "management_authentication_required", "需要有效的管理入口会话");
    const body = workerImageSelectionSchema.parse(await request.json());
    const workerImageVersion = selectWorkerImageVersion(await dependencies.workerImages(), {
      companyId: dependencies.scope.companyId,
      versionId: body.workerImageVersionId,
    });
    let settings;
    try {
      settings = dependencies.settings.selectWorkerImageVersion({
        expectedVersion: body.expectedVersion,
        workerImageVersion,
        actor: {
          userId: session.userId,
          companyId: dependencies.scope.companyId,
          haGroupId: dependencies.scope.haGroupId,
        },
        now: dependencies.now(),
      });
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
      if (code !== "gateway_settings_runtime_required" || !dependencies.fallbackWorkerRuntime) throw error;
      settings = dependencies.settings.save({
        expectedVersion: body.expectedVersion,
        workerRuntime: dependencies.fallbackWorkerRuntime,
        modelAliases: [],
        residentSlots: 1,
        elasticLimit: 0,
        actor: {
          userId: session.userId,
          companyId: dependencies.scope.companyId,
          haGroupId: dependencies.scope.haGroupId,
        },
        now: dependencies.now(),
      }, workerImageVersion);
    }
    return Response.json({ ok: true, settings }, { headers: NO_STORE });
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code
      : "management_request_invalid";
    return failure(code.includes("version_conflict") ? 409 : 400, code, "管理请求无效");
  }
}

function managementLaunchPath(value: string): string {
  return value === "/" || /^\/\?projectId=[A-Za-z0-9._~-]{1,191}$/u.test(value) ? value : "/";
}

export async function handleManagementSettingsRequest(
  request: Request,
  dependencies: ManagementSettingsDependencies,
): Promise<Response> {
  try {
    const session = authenticate(request, dependencies);
    if (!session) return failure(401, "management_authentication_required", "需要有效的管理入口会话");
    if (request.method === "GET") {
      let workerImages: WorkerImageCatalogSource[] = [];
      let workerImageCatalogError: string | null = null;
      try {
        workerImages = await dependencies.workerImages();
      } catch (error) {
        workerImageCatalogError = error && typeof error === "object" && "code" in error
          && typeof error.code === "string"
          ? error.code
          : "worker_image_catalog_unavailable";
      }
      return Response.json({
        settings: dependencies.settings.read({ fallback: fallback() }),
        audit: dependencies.settings.audit(20),
        workerImages,
        workerImageCatalogError,
        workerImageHistory: dependencies.settings.workerImageHistory(),
      }, { headers: NO_STORE });
    }
    if (request.method === "PUT") {
      const body = saveSchema.parse(await request.json());
      const workerImageVersion = selectWorkerImageVersion(await dependencies.workerImages(), {
        companyId: dependencies.scope.companyId,
        versionId: body.workerImageVersionId,
      });
      const settings = dependencies.settings.save({
        expectedVersion: body.expectedVersion,
        workerRuntime: body.workerRuntime as GatewayWorkerRuntimeConfig,
        modelAliases: body.modelAliases,
        residentSlots: body.residentSlots,
        elasticLimit: body.elasticLimit,
        actor: {
          userId: session.userId,
          companyId: dependencies.scope.companyId,
          haGroupId: dependencies.scope.haGroupId,
        },
        now: dependencies.now(),
      }, workerImageVersion);
      return Response.json({ ok: true, settings }, { headers: NO_STORE });
    }
    return failure(405, "method_not_allowed", "管理请求方法不支持");
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code
      : "management_request_invalid";
    return failure(code.includes("version_conflict") ? 409 : 400, code, "管理请求无效");
  }
}

function secureCookie(request: Request): string {
  const forwardedProto = request.headers.get("x-forwarded-proto")?.split(",", 1)[0]?.trim().toLowerCase();
  return new URL(request.url).protocol === "https:" || forwardedProto === "https" ? " Secure;" : "";
}

function authenticate(request: Request, dependencies: ManagementSettingsDependencies) {
  return readManagementSession(request, dependencies);
}

function cookieValue(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const segment of header.split(";")) {
    const trimmed = segment.trim();
    if (trimmed.startsWith(`${name}=`)) {
      try {
        return decodeURIComponent(trimmed.slice(name.length + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}

function fallback() {
  return {
    workerRuntime: null,
    modelAliases: [],
    residentSlots: 1,
    elasticLimit: 0,
  };
}

function failure(status: number, errorCode: string, message: string): Response {
  return Response.json({ ok: false, errorCode, message }, { status, headers: NO_STORE });
}
