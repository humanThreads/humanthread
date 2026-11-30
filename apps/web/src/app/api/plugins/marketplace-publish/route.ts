import { publishMarketplacePlugin } from "@humanthread/db";
import { z } from "zod";

import {
  pluginCommandFailure,
  pluginCommandSuccess,
  resolvePluginCompanyRole,
} from "@/lib/plugins/plugin-installation-http";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

const publishSchema = z.object({
  companyId: z.string().trim().min(1).max(64),
  packageVersionId: z.string().trim().length(32),
  catalogKind: z.enum(["runtime_dependency", "business_scenario"]).optional(),
}).strict();

/**
 * 把已验证的包版本上架到插件市场。
 *
 * 与种子数据不同：这里的条目指向真实包版本，用户安装时可追溯到产物与摘要。
 */
export async function POST(request: Request): Promise<Response> {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const input = publishSchema.parse(await request.json());
    const role = await resolvePluginCompanyRole({ userId: actor.userId, companyId: input.companyId });
    if (role !== "owner" && role !== "admin") {
      throw Object.assign(new Error("Company plugin management is required"), { code: "plugin_installation_unauthorized" });
    }
    const entry = await publishMarketplacePlugin({
      packageVersionId: input.packageVersionId,
      actorUserId: actor.userId,
      ...(input.catalogKind ? { catalogKind: input.catalogKind } : {}),
    });
    return pluginCommandSuccess(entry, 201);
  } catch (error) {
    return pluginCommandFailure(error);
  }
}
