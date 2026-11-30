import { getPluginPackageVersionCatalog } from "@humanthread/db";
import { z } from "zod";

import {
  pluginCommandFailure,
  pluginCommandSuccess,
  resolvePluginCompanyRole,
} from "@/lib/plugins/plugin-installation-http";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

const querySchema = z.object({
  companyId: z.string().trim().min(1).max(64),
  packageId: z.string().trim().min(3).max(191).optional(),
}).strict();

export async function GET(request: Request): Promise<Response> {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const url = new URL(request.url);
    const input = querySchema.parse({
      companyId: url.searchParams.get("companyId") ?? undefined,
      packageId: url.searchParams.get("packageId") ?? undefined,
    });
    const role = await resolvePluginCompanyRole({ userId: actor.userId, companyId: input.companyId });
    if (!role) throw Object.assign(new Error("Company plugin access is required"), { code: "authorization_denied" });
    return pluginCommandSuccess(await getPluginPackageVersionCatalog({
      companyId: input.companyId,
      ...(input.packageId === undefined ? {} : { packageId: input.packageId }),
    }));
  } catch (error) {
    return pluginCommandFailure(error);
  }
}
