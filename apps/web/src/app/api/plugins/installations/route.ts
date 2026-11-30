import { installPlugin, listPluginInstallations } from "@humanthread/db";
import { z } from "zod";

import {
  pluginCommandFailure,
  pluginCommandSuccess,
  resolvePluginCompanyRole,
} from "@/lib/plugins/plugin-installation-http";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

const companyId = z.string().trim().min(1).max(64);
const createInstallationSchema = z.object({
  commandId: z.string().trim().min(1).max(128),
  companyId,
  packageVersionId: z.string().regex(/^[a-f0-9]{32}$/u),
  displayName: z.string().trim().min(1).max(191).optional(),
}).strict();

export async function GET(request: Request): Promise<Response> {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const id = companyId.parse(new URL(request.url).searchParams.get("companyId"));
    const role = await resolvePluginCompanyRole({ userId: actor.userId, companyId: id });
    if (!role) throw Object.assign(new Error("Company plugin access is required"), { code: "authorization_denied" });
    return pluginCommandSuccess(await listPluginInstallations({ companyId: id, userId: actor.userId }));
  } catch (error) {
    return pluginCommandFailure(error);
  }
}

export async function POST(request: Request): Promise<Response> {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const input = createInstallationSchema.parse(await request.json());
    const role = await resolvePluginCompanyRole({ userId: actor.userId, companyId: input.companyId });
    if (role !== "owner" && role !== "admin") {
      throw Object.assign(new Error("Company plugin management is required"), { code: "plugin_installation_unauthorized" });
    }
    const result = await installPlugin({
      commandId: input.commandId,
      companyId: input.companyId,
      packageVersionId: input.packageVersionId,
      ...(input.displayName === undefined ? {} : { displayName: input.displayName }),
      actorUserId: actor.userId,
      actorRole: role,
      now: new Date(),
    });
    return pluginCommandSuccess(result, result.replayed ? 200 : 201);
  } catch (error) {
    return pluginCommandFailure(error);
  }
}
