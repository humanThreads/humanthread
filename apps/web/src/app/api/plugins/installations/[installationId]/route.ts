import {
  disablePlugin,
  enablePlugin,
  rollbackPlugin,
  uninstallPlugin,
  upgradePlugin,
} from "@humanthread/db";
import { z } from "zod";

import {
  pluginCommandFailure,
  pluginCommandSuccess,
  resolvePluginCompanyRole,
} from "@/lib/plugins/plugin-installation-http";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

const base = {
  commandId: z.string().trim().min(1).max(128),
  companyId: z.string().trim().min(1).max(64),
  expectedRevision: z.number().int().positive(),
};
const lifecycleSchema = z.discriminatedUnion("action", [
  z.object({ ...base, action: z.literal("upgrade"), packageVersionId: z.string().regex(/^[a-f0-9]{32}$/u) }).strict(),
  z.object({ ...base, action: z.literal("rollback"), installationVersionId: z.string().regex(/^[a-f0-9]{32}$/u) }).strict(),
  z.object({ ...base, action: z.literal("disable") }).strict(),
  z.object({ ...base, action: z.literal("enable") }).strict(),
  z.object({ ...base, action: z.literal("uninstall") }).strict(),
]);

export async function PATCH(
  request: Request,
  context: { params: Promise<{ installationId: string }> },
): Promise<Response> {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const { installationId: rawInstallationId } = await context.params;
    const installationId = z.string().regex(/^[a-f0-9]{32}$/u).parse(rawInstallationId);
    const body = lifecycleSchema.parse(await request.json());
    const role = await resolvePluginCompanyRole({ userId: actor.userId, companyId: body.companyId });
    if (role !== "owner" && role !== "admin") {
      throw Object.assign(new Error("Company plugin management is required"), { code: "plugin_installation_unauthorized" });
    }
    const command = {
      commandId: body.commandId,
      companyId: body.companyId,
      installationId,
      actorUserId: actor.userId,
      actorRole: role,
      expectedRevision: body.expectedRevision,
      now: new Date(),
    };
    const result = body.action === "upgrade"
      ? await upgradePlugin({ ...command, packageVersionId: body.packageVersionId })
      : body.action === "rollback"
        ? await rollbackPlugin({ ...command, installationVersionId: body.installationVersionId })
        : body.action === "disable"
          ? await disablePlugin(command)
          : body.action === "enable"
            ? await enablePlugin(command)
            : await uninstallPlugin(command);
    return pluginCommandSuccess(result);
  } catch (error) {
    return pluginCommandFailure(error);
  }
}
