import { prisma } from "../../../../../packages/db/src/index";

/** 仅用于创建弹窗的负责人选项；先批量核验当前成员身份，再读取授权公司的活跃成员。 */
export async function getProjectCreateCompanyManagers(input: {
  userId: string;
  spaces: ReadonlyArray<{ companyId: string; spaceId: string }>;
  db?: { companyMember: { findMany: typeof prisma.companyMember.findMany } };
}): Promise<Array<{ id: string; name: string; spaceId: string }>> {
  const companyIds = [...new Set(input.spaces.map((space) => space.companyId))];
  if (companyIds.length === 0) return [];
  const db = input.db ?? prisma;
  // 与原settings reader相同：核验active companyMember，不额外改变company.status语义。
  const memberships = await db.companyMember.findMany({
    where: { userId: input.userId, status: "active", companyId: { in: companyIds } },
    select: { companyId: true },
  });
  const authorizedIds = companyIds.filter((id) => memberships.some((membership) => membership.companyId === id));
  if (authorizedIds.length === 0) return [];
  const members = await db.companyMember.findMany({
    where: { companyId: { in: authorizedIds }, status: "active" },
    orderBy: [{ role: "asc" }, { createdAt: "asc" }],
    select: { companyId: true, user: { select: { id: true, name: true } } },
  });
  const seen = new Set<string>();
  return input.spaces.flatMap((space) => {
    const key = JSON.stringify([space.companyId, space.spaceId]);
    if (seen.has(key) || !authorizedIds.includes(space.companyId)) return [];
    seen.add(key);
    return members.filter((member) => member.companyId === space.companyId).map((member) => ({ ...member.user, spaceId: space.spaceId }));
  });
}
