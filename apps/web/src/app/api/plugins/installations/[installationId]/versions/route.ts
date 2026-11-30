import { getPluginInstallationHistory } from "@humanthread/db";
import { z } from "zod";

import {
  pluginCommandFailure,
  pluginCommandSuccess,
  resolvePluginCompanyRole,
} from "@/lib/plugins/plugin-installation-http";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

export async function GET(
  request: Request,
  context: { params: Promise<{ installationId: string }> },
): Promise<Response> {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const { installationId } = await context.params;
    const companyId = z.string().trim().min(1).max(64).parse(new URL(request.url).searchParams.get("companyId"));
    if (!await resolvePluginCompanyRole({ userId: actor.userId, companyId })) {
      throw Object.assign(new Error("Company plugin access is required"), { code: "authorization_denied" });
    }
    return pluginCommandSuccess(await getPluginInstallationHistory({ companyId, installationId }));
  } catch (error) {
    return pluginCommandFailure(error);
  }
}
