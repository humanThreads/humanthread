import { prisma } from "@humanthread/db";
import { NextResponse } from "next/server";
import { z } from "zod";
import {
  createSpaceTeamCommand,
  deleteSpaceTeamCommand,
  moveSpaceTeamCommand,
  type SpaceTeamCommandStore,
} from "@/lib/orchestration/space-team-commands";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

export const runtime = "nodejs";

const bodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("create"), spaceId: z.string().min(1).max(96), parentId: z.string().regex(/^[a-f0-9]{32}$/u).nullable(), name: z.string().min(1).max(191) }).strict(),
  z.object({ action: z.literal("move"), spaceId: z.string().min(1).max(96), id: z.string().regex(/^[a-f0-9]{32}$/u), newParentId: z.string().regex(/^[a-f0-9]{32}$/u).nullable() }).strict(),
  z.object({ action: z.literal("delete"), spaceId: z.string().min(1).max(96), id: z.string().regex(/^[a-f0-9]{32}$/u) }).strict(),
]);

/** Prisma adapter for the injectable command store. */
export function prismaCommandStore(): SpaceTeamCommandStore {
  return {
    async findById(input) {
      return prisma.spaceTeam.findFirst({ where: { spaceId: input.spaceId, id: input.id }, select: { id: true, parentId: true, name: true, path: true, depth: true } });
    },
    async findByParentAndName(input) {
      return prisma.spaceTeam.findFirst({ where: { spaceId: input.spaceId, parentId: input.parentId, name: input.name }, select: { id: true } });
    },
    async insert(row) { await prisma.spaceTeam.create({ data: row }); },
    async updateSubtreePathPrefix(input) {
      const rows = await prisma.spaceTeam.findMany({ where: { spaceId: input.spaceId, path: { startsWith: input.fromPrefix } }, select: { id: true, path: true } });
      for (const row of rows) {
        const path = input.toPrefix + row.path.slice(input.fromPrefix.length);
        await prisma.spaceTeam.update({ where: { id: row.id }, data: { path, depth: path.split("/").filter(Boolean).length - 1 } });
      }
    },
    async updateParent(input) {
      await prisma.spaceTeam.update({ where: { id: input.id }, data: { parentId: input.parentId, path: input.path, depth: input.path.split("/").filter(Boolean).length - 1 } });
    },
    async deleteById(input) {
      const result = await prisma.spaceTeam.deleteMany({ where: { spaceId: input.spaceId, id: input.id } });
      return result.count > 0;
    },
    async countChildren(input) { return prisma.spaceTeam.count({ where: { spaceId: input.spaceId, parentId: input.id } }); },
    async countMembers(input) { return prisma.spaceTeamMembership.count({ where: { spaceId: input.spaceId, teamId: input.teamId } }); },
    async countProjects(input) { return prisma.project.count({ where: { spaceTeamId: input.teamId } }); },
  };
}

function fail(status: number, code: string, error: string) {
  return NextResponse.json({ ok: false, code, error }, { status, headers: { "cache-control": "no-store" } });
}

function handle(error: unknown) {
  if (error instanceof z.ZodError) return fail(400, "validation_failed", "请求参数不合法");
  const message = error instanceof Error ? error.message : "";
  if (message === "Workbench API authentication required") return fail(401, "unauthenticated", "请先登录 HumanThread");
  if (/not found/u.test(message)) return fail(404, "not_found", message);
  if (/already exists|required|too long|cycle|子团队|成员|项目/u.test(message)) return fail(422, "invalid_request", message);
  return fail(500, "internal_error", "组织架构操作失败，请稍后重试");
}

export async function POST(request: Request) {
  try {
    // Any signed-in user may read the tree, but mutations require an
    // organisation manager; resolveWorkbenchApiActor already rejects anonymous.
    await resolveWorkbenchApiActor(request);
    const body = bodySchema.parse(await request.json());
    const store = prismaCommandStore();
    const result = body.action === "create"
      ? await createSpaceTeamCommand({ spaceId: body.spaceId, parentId: body.parentId, name: body.name, actorUserId: (await resolveWorkbenchApiActor(request)).userId }, store)
      : body.action === "move"
        ? await moveSpaceTeamCommand({ spaceId: body.spaceId, id: body.id, newParentId: body.newParentId }, store)
        : await deleteSpaceTeamCommand({ spaceId: body.spaceId, id: body.id }, store).then(() => ({ deleted: body.id }));
    return NextResponse.json({ ok: true, result }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return handle(error);
  }
}
