import { prisma } from "../../../../../packages/db/src/index";

/**
 * 项目可用模型清单，用于团队设计器里给角色挑选模型。
 *
 * 数据来源是网关通过 inventory 上报并落库的模型站点投影，
 * 平台不直连网关，因此读取本地投影即可。
 */
export async function listProjectModelRefs(input: { projectId: string }): Promise<string[]> {
  const project = await prisma.project.findUnique({
    where: { id: input.projectId },
    select: { companyId: true },
  }).catch(() => null);
  if (!project?.companyId) return [];
  return listCompanyModelRefs({ companyId: project.companyId });
}

/** 空间级视图（如组织架构）不绑项目，直接按公司读取已上报的模型清单。 */
export async function listCompanyModelRefs(input: { companyId: string }): Promise<string[]> {
  const sites = await prisma.gatewayModelSiteProjection.findMany({
    select: { models: true, health: true },
    orderBy: { name: "asc" },
  }).catch(() => []);
  const collected = new Set<string>();
  for (const site of sites) {
    // 只把健康站点里的模型作为候选；不可用站点不应引导用户选择。
    if (site.health === "unavailable") continue;
    const models = Array.isArray(site.models) ? site.models : [];
    for (const model of models) {
      if (typeof model === "string" && model.trim()) collected.add(model.trim());
    }
  }
  return [...collected].sort();
}
