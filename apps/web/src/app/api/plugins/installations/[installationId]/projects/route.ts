import { grantPluginToProject, revokePluginProjectGrant } from "@humanthread/db";
import { z } from "zod";

import {
  pluginCommandFailure,
  pluginCommandSuccess,
  resolvePluginCompanyRole,
} from "@/lib/plugins/plugin-installation-http";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

const projectGrantSchema = z.object({
  commandId: z.string().trim().min(1).max(128),
  companyId: z.string().trim().min(1).max(64),
  projectId: z.string().trim().min(1).max(64),
  /**
   * remote_connector 端点策略。端点只能在这里显式下发，
   * 且必须落在 network 白名单内（DB 层会再校验一次）。
   */
  remoteConnector: z.object({
    baseUrl: z.string().url().max(2_048).optional(),
    network: z.array(z.string().url().max(2_048)).max(32).optional(),
  }).strict().optional(),
}).strict();

export async function POST(request: Request, context: { params: Promise<{ installationId: string }> }): Promise<Response> {
  return mutateProjectGrant(request, context, "grant");
}

export async function DELETE(request: Request, context: { params: Promise<{ installationId: string }> }): Promise<Response> {
  return mutateProjectGrant(request, context, "revoke");
}

async function mutateProjectGrant(
  request: Request,
  context: { params: Promise<{ installationId: string }> },
  action: "grant" | "revoke",
): Promise<Response> {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const installationId = z.string().regex(/^[a-f0-9]{32}$/u).parse((await context.params).installationId);
    const body = projectGrantSchema.parse(await request.json());
    const role = await resolvePluginCompanyRole({ userId: actor.userId, companyId: body.companyId });
    if (role !== "owner" && role !== "admin") {
      throw Object.assign(new Error("Company plugin management is required"), { code: "plugin_installation_unauthorized" });
    }
    // exactOptionalPropertyTypes：显式解构，避免把 undefined 当作存在的键传出。
    const { remoteConnector, ...rest } = body;
    const command = {
      ...rest,
      installationId,
      actorUserId: actor.userId,
      actorRole: role,
      now: new Date(),
      ...(remoteConnector === undefined ? {} : { remoteConnector }),
    };
    if (action === "grant") {
      return pluginCommandSuccess(await grantPluginToProject(command), 201);
    }
    await revokePluginProjectGrant(command);
    return pluginCommandSuccess({ revoked: true });
  } catch (error) {
    return pluginCommandFailure(error);
  }
}
