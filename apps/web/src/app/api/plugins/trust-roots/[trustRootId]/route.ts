import { revokePluginTrustRoot } from "@humanthread/db";
import { z } from "zod";

import {
  pluginCommandFailure,
  pluginCommandSuccess,
  resolvePluginCompanyRole,
} from "@/lib/plugins/plugin-installation-http";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

const revokeSchema = z.object({
  companyId: z.string().trim().min(1).max(64),
}).strict();

export async function DELETE(
  request: Request,
  context: { params: Promise<{ trustRootId: string }> },
): Promise<Response> {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const { trustRootId: rawTrustRootId } = await context.params;
    const trustRootId = z.string().regex(/^[a-f0-9]{32}$/u).parse(rawTrustRootId);
    const input = revokeSchema.parse(await request.json());
    const role = await resolvePluginCompanyRole({ userId: actor.userId, companyId: input.companyId });
    if (role !== "owner" && role !== "admin") {
      throw Object.assign(new Error("Company plugin management is required"), { code: "plugin_installation_unauthorized" });
    }
    await revokePluginTrustRoot({
      companyId: input.companyId,
      trustRootId,
      actorUserId: actor.userId,
      actorRole: role,
      now: new Date(),
    });
    return pluginCommandSuccess({ revoked: true });
  } catch (error) {
    return pluginCommandFailure(error);
  }
}
