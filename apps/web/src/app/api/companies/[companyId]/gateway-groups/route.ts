import {
  createGatewayBinding,
  deleteGatewayGroup,
  listGatewayGroups,
  renameGatewayGroup,
  reissueGatewayBinding,
  revokeGatewayNode,
} from "@humanthread/db";
import { z } from "zod";

import {
  buildGatewayInstallCommand,
  DEFAULT_KUBERNETES_NAMESPACE,
  isValidKubernetesNamespace,
  type GatewayDeploymentMethod,
} from "@/lib/local-gateway/install-command";
import { getGatewayReleaseConfig } from "@/lib/local-gateway/release-config";
import { resolveWorkerManagementScope } from "@/lib/orchestration/worker-resource-scope";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";
import { getWorkbenchSiteSettings } from "@/lib/workbench/workbench-site-settings";

export const runtime = "nodejs";

const exposureSchema = z.object({
  proxyEnabled: z.boolean().default(true),
  ingressEnabled: z.boolean().default(false),
  directEnabled: z.boolean().default(false),
  ingressClass: z.string().trim().min(1).max(253).optional(),
  publicHost: z.string().trim().min(1).max(253).optional(),
  tlsSecret: z.string().trim().min(1).max(253).optional(),
}).strict();

const createBindingSchema = z.object({
  displayName: z.string().trim().min(1).max(191),
  roleHint: z.enum(["leader", "standby"]),
  deploymentMethod: z.enum(["linux", "kubernetes"]).default("linux"),
  kubernetesNamespace: kubernetesNamespaceSchema().default(DEFAULT_KUBERNETES_NAMESPACE),
  exposure: exposureSchema.optional(),
}).strict();

const renameSchema = z.object({
  action: z.literal("rename"),
  id: gatewayGroupIdSchema(),
  displayName: z.string().trim().min(1).max(191),
}).strict();

const reissueSchema = z.object({
  action: z.literal("reissue"),
  id: gatewayGroupIdSchema(),
  roleHint: z.enum(["leader", "standby"]),
  deploymentMethod: z.enum(["linux", "kubernetes"]).default("linux"),
  kubernetesNamespace: kubernetesNamespaceSchema().default(DEFAULT_KUBERNETES_NAMESPACE),
}).strict();

const revokeNodeSchema = z.object({
  action: z.literal("revoke_node"),
  id: gatewayGroupIdSchema(),
  nodeId: z.string().regex(/^[a-f0-9]{32}$/u),
}).strict();

const lifecycleSchema = z.discriminatedUnion("action", [
  renameSchema,
  reissueSchema,
  revokeNodeSchema,
]);

const deleteSchema = z.object({
  id: gatewayGroupIdSchema(),
  confirmName: z.string().trim().min(1).max(191),
}).strict();

const NO_STORE_HEADERS = { "cache-control": "no-store" } as const;

export async function GET(
  request: Request,
  context: { params: Promise<{ companyId: string }> },
): Promise<Response> {
  try {
    const { companyId } = await context.params;
    const actor = await resolveWorkbenchApiActor(request);
    await requireCompanyManager(actor.userId, companyId);
    const groups = await listGatewayGroups({ companyId });
    return Response.json({ groups }, { headers: NO_STORE_HEADERS });
  } catch (error) {
    return failure(error);
  }
}

export async function POST(
  request: Request,
  context: { params: Promise<{ companyId: string }> },
): Promise<Response> {
  try {
    const { companyId } = await context.params;
    const actor = await resolveWorkbenchApiActor(request);
    await requireCompanyManager(actor.userId, companyId);
    const input = createBindingSchema.parse(await request.json());
    const release = await getGatewayReleaseConfig();
    if (!release) return releaseNotPublished();
    const now = new Date();
    const issued = await createGatewayBinding({
      companyId,
      displayName: input.displayName,
      roleHint: input.roleHint,
      ...(input.exposure ? { exposure: input.exposure } : {}),
      now,
      expiresAt: new Date(now.getTime() + 30 * 60_000),
    });
    const { siteBaseUrl } = await getWorkbenchSiteSettings();
    const installCommand = buildGatewayInstallCommand({
      platformUrl: siteBaseUrl,
      companyId,
      groupId: issued.group.id,
      bindingToken: issued.bindingToken,
      installationId: `gateway-${issued.binding.id.slice(0, 24)}`,
      role: issued.binding.roleHint,
      imageReference: release.imageReference,
      imageDigest: release.imageDigest,
      workerImageReference: release.workerImageReference,
      workerImageDigest: release.workerImageDigest,
      imagePullSecret: release.kubernetesImagePullSecret,
      ...(release.kubernetesStorageClass ? { storageClass: release.kubernetesStorageClass } : {}),
      storageSize: release.kubernetesStorageSize,
      workerDataClaim: release.kubernetesWorkerDataClaim,
      ingressClass: release.kubernetesIngressClass,
      proxyEnabled: issued.group.exposure?.proxyEnabled ?? true,
      ingressEnabled: issued.group.exposure?.ingressEnabled ?? false,
      directEnabled: issued.group.exposure?.directEnabled ?? false,
      ...(issued.group.exposure?.ingressClass ? { ingressClass: issued.group.exposure.ingressClass } : {}),
      ...(issued.group.exposure?.publicHost ? { publicHost: issued.group.exposure.publicHost } : {}),
      ...(issued.group.exposure?.tlsSecret ? { tlsSecret: issued.group.exposure.tlsSecret } : {}),
      kubernetesNamespace: input.kubernetesNamespace,
    }, input.deploymentMethod as GatewayDeploymentMethod);
    return Response.json({
      ...issued,
      deploymentMethod: input.deploymentMethod as GatewayDeploymentMethod,
      installCommand,
    }, { status: 201, headers: NO_STORE_HEADERS });
  } catch (error) {
    return failure(error);
  }
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ companyId: string }> },
): Promise<Response> {
  try {
    const { companyId } = await context.params;
    const actor = await resolveWorkbenchApiActor(request);
    await requireCompanyManager(actor.userId, companyId);
    const input = lifecycleSchema.parse(await request.json());
    const now = new Date();

    if (input.action === "rename") {
      const group = await renameGatewayGroup({
        companyId,
        gatewayGroupId: input.id,
        displayName: input.displayName,
        now,
      });
      if ("code" in group) return lifecycleFailure(group.code);
      return Response.json({ group }, { headers: NO_STORE_HEADERS });
    }

    if (input.action === "revoke_node") {
      const node = await revokeGatewayNode({
        companyId,
        gatewayGroupId: input.id,
        nodeId: input.nodeId,
        now,
      });
      if ("code" in node) return lifecycleFailure(node.code);
      return Response.json({ node }, { headers: NO_STORE_HEADERS });
    }

    const release = await getGatewayReleaseConfig();
    if (!release) return releaseNotPublished();
    const issued = await reissueGatewayBinding({
      companyId,
      gatewayGroupId: input.id,
      roleHint: input.roleHint,
      now,
      expiresAt: new Date(now.getTime() + 30 * 60_000),
    });
    if ("code" in issued) return lifecycleFailure(issued.code);
    const { siteBaseUrl } = await getWorkbenchSiteSettings();
    const installCommand = buildGatewayInstallCommand({
      platformUrl: siteBaseUrl,
      companyId,
      groupId: issued.group.id,
      bindingToken: issued.bindingToken,
      installationId: `gateway-${issued.binding.id.slice(0, 24)}`,
      role: issued.binding.roleHint,
      imageReference: release.imageReference,
      imageDigest: release.imageDigest,
      workerImageReference: release.workerImageReference,
      workerImageDigest: release.workerImageDigest,
      imagePullSecret: release.kubernetesImagePullSecret,
      ...(release.kubernetesStorageClass ? { storageClass: release.kubernetesStorageClass } : {}),
      storageSize: release.kubernetesStorageSize,
      workerDataClaim: release.kubernetesWorkerDataClaim,
      ingressClass: release.kubernetesIngressClass,
      proxyEnabled: issued.group.exposure?.proxyEnabled ?? true,
      ingressEnabled: issued.group.exposure?.ingressEnabled ?? false,
      directEnabled: issued.group.exposure?.directEnabled ?? false,
      ...(issued.group.exposure?.ingressClass ? { ingressClass: issued.group.exposure.ingressClass } : {}),
      ...(issued.group.exposure?.publicHost ? { publicHost: issued.group.exposure.publicHost } : {}),
      ...(issued.group.exposure?.tlsSecret ? { tlsSecret: issued.group.exposure.tlsSecret } : {}),
      kubernetesNamespace: input.kubernetesNamespace,
    }, input.deploymentMethod as GatewayDeploymentMethod);
    return Response.json({
      ...issued,
      deploymentMethod: input.deploymentMethod,
      installCommand,
    }, { headers: NO_STORE_HEADERS });
  } catch (error) {
    return failure(error);
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ companyId: string }> },
): Promise<Response> {
  try {
    const { companyId } = await context.params;
    const actor = await resolveWorkbenchApiActor(request);
    await requireCompanyManager(actor.userId, companyId);
    const input = deleteSchema.parse(await request.json());
    const result = await deleteGatewayGroup({
      companyId,
      gatewayGroupId: input.id,
      confirmation: input.confirmName,
      now: new Date(),
    });
    if ("code" in result) return lifecycleFailure(result.code);
    return Response.json(result, { headers: NO_STORE_HEADERS });
  } catch (error) {
    return failure(error);
  }
}

async function requireCompanyManager(userId: string, companyId: string): Promise<void> {
  await resolveWorkerManagementScope({ userId, companyId });
}

function gatewayGroupIdSchema() {
  return z.string().regex(/^[a-f0-9]{32}$/u);
}

function kubernetesNamespaceSchema() {
  return z.string().trim().refine(isValidKubernetesNamespace, {
    message: "Kubernetes namespace 必须符合 DNS-1123 且不超过 63 个字符",
  });
}

function releaseNotPublished(): Response {
  return Response.json({
    errorCode: "gateway_release_not_published",
    message: "尚未发布可安装的网关镜像",
  }, { status: 503, headers: NO_STORE_HEADERS });
}

function lifecycleFailure(code: string): Response {
  const status = code === "gateway_not_found"
    ? 404
    : [
        "gateway_confirmation_mismatch",
        "gateway_group_has_active_tasks",
        "gateway_group_name_conflict",
        "gateway_node_busy",
      ].includes(code)
      ? 409
      : 400;
  return Response.json({
    errorCode: code,
    message: gatewayLifecycleMessage(code),
  }, { status, headers: NO_STORE_HEADERS });
}

function gatewayLifecycleMessage(code: string): string {
  return ({
    gateway_confirmation_mismatch: "网关组名称不匹配，未执行删除。",
    gateway_group_has_active_tasks: "该网关仍有执行中的任务，暂不能删除。",
    gateway_group_name_conflict: "公司内已存在同名网关组。",
    gateway_node_busy: "该节点仍有执行中的任务，暂不能撤销。",
    gateway_not_found: "执行网关不存在或不属于当前公司。",
  } as Record<string, string>)[code] ?? "执行网关操作失败。";
}

function failure(error: unknown): Response {
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string"
    && error.code.startsWith("gateway_")) {
    return lifecycleFailure(error.code);
  }
  const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code
    : "validation_failed";
  const status = error instanceof Error && error.message === "Workbench API authentication required"
    ? 401
    : code === "authorization_denied" ? 403 : 400;
  return Response.json({
    errorCode: status === 401 ? "unauthorized" : code,
    message: error instanceof Error ? error.message : "Gateway request failed",
  }, { status, headers: NO_STORE_HEADERS });
}
