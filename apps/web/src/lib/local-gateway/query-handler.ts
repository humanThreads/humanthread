import { z } from "zod";

import {
  buildGatewayMigrationExchange,
  listAvailableWorkerImages,
  listGatewayApprovals,
  listGatewayBoundProjects,
  listGatewayTaskIntents,
  listGatewayModelSiteProjections,
  readGatewayExecutionAssignment,
} from "@humanthread/db";

import {
  authenticateGatewayPlatformRequest,
  platformGatewayCompanyDigest,
  type PlatformGatewayAuthDependencies,
} from "./platform-auth";
import { buildGatewayExecutionAssignment } from "./execution-assignment";
import { gatewayErrorResponse } from "./route-support";

const companyIdSchema = z.string().trim().min(1).max(64);
const taskIdSchema = z.string().trim().min(1).max(191);

export async function handleSignedGatewayQuery(
  request: Request,
  dependencies: {
    authenticate?: typeof authenticateGatewayPlatformRequest;
    authOverrides?: Partial<PlatformGatewayAuthDependencies>;
    companyDigest?: (companyId: string) => string;
    now?: () => Date;
  } = {},
): Promise<Response> {
  let body: string;
  try {
    body = await request.text();
  } catch {
    return gatewayErrorResponse("validation_failed", "Gateway request body could not be read");
  }
  const authenticated = await (dependencies.authenticate ?? authenticateGatewayPlatformRequest)({
    request,
    body,
  }, dependencies.authOverrides);
  if (!authenticated.ok) return gatewayErrorResponse(authenticated.code, "Gateway request authentication failed");
  const query = new URL(request.url).searchParams;
  const path = new URL(request.url).pathname;
  const parsedCompany = companyIdSchema.safeParse(query.get("companyId"));
  if (!parsedCompany.success) return gatewayErrorResponse("validation_failed", "Gateway query is invalid");
  const companyDigest = (dependencies.companyDigest ?? platformGatewayCompanyDigest)(parsedCompany.data);
  if (companyDigest !== authenticated.companyDigest) {
    return gatewayErrorResponse("gateway_company_mismatch", "Gateway company identity is invalid");
  }
  try {
    if (path === "/api/gateway/worker-images") {
      const sources = await listAvailableWorkerImages({ companyId: parsedCompany.data });
      return Response.json({ ok: true, sources }, { headers: { "cache-control": "no-store" } });
    }
    if (path === "/api/gateway/task-intents") {
      const result = await listGatewayTaskIntents({
        gatewayId: authenticated.gatewayId,
        companyId: parsedCompany.data,
        now: (dependencies.now ?? (() => new Date()))(),
      });
      return Response.json({ ok: true, result }, { headers: { "cache-control": "no-store" } });
    }
    if (path === "/api/gateway/migration-exchange") {
      try {
        const packages = await buildGatewayMigrationExchange({
          companyId: parsedCompany.data,
          gatewayId: authenticated.gatewayId,
          now: (dependencies.now ?? (() => new Date()))(),
        });
        return Response.json({ ok: true, result: { packages } }, { headers: { "cache-control": "no-store" } });
      } catch (error) {
        const code = typeof error === "object" && error && "code" in error
          ? String((error as { code: unknown }).code)
          : "migration_failed";
        return gatewayErrorResponse(code, "Gateway migration exchange failed");
      }
    }
    if (path === "/api/gateway/execution-assignments") {
      const parsedTask = taskIdSchema.safeParse(query.get("taskId"));
      if (!parsedTask.success) return gatewayErrorResponse("validation_failed", "Gateway query is invalid");
      const source = await readGatewayExecutionAssignment({
        gatewayId: authenticated.gatewayId,
        companyId: parsedCompany.data,
        taskId: parsedTask.data,
      });
      if ("code" in source) {
        return gatewayErrorResponse(source.code, "Gateway execution assignment is unavailable");
      }
      const assignment = buildGatewayExecutionAssignment(source);
      return Response.json({ ok: true, result: { assignment } }, { headers: { "cache-control": "no-store" } });
    }
    if (path === "/api/gateway/approvals") {
      const result = await listGatewayApprovals({
        gatewayId: authenticated.gatewayId,
        companyId: parsedCompany.data,
        now: (dependencies.now ?? (() => new Date()))(),
      });
      return Response.json({ ok: true, result }, { headers: { "cache-control": "no-store" } });
    }
    if (path === "/api/gateway/project-bindings") {
      const result = await listGatewayBoundProjects({
        gatewayId: authenticated.gatewayId,
        companyId: parsedCompany.data,
      });
      return Response.json({ ok: true, result }, { headers: { "cache-control": "no-store" } });
    }
    if (path === "/api/gateway/model-sites") {
      const result = await listGatewayModelSiteProjections({
        gatewayId: authenticated.gatewayId,
        companyId: parsedCompany.data,
      });
      return Response.json({ ok: true, result }, { headers: { "cache-control": "no-store" } });
    }
    return gatewayErrorResponse("gateway_not_found", "Gateway endpoint was not found");
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code
      : "validation_failed";
    return gatewayErrorResponse(code, "Gateway query failed");
  }
}
