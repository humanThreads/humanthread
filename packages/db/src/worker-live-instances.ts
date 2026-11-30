import { prisma } from "./prisma";

export interface LiveWorkerInstance {
  instanceId: string;
  poolId: string;
  runtime: string;
  lastSeenAt: Date | null;
  expiresAt: Date;
}

interface LiveWorkerInstanceDb {
  project: {
    findUnique(args: unknown): Promise<{ workerPoolId: string | null } | null>;
  };
  workerPoolSession: {
    findMany(args: unknown): Promise<Array<{ instanceId: string; workerPoolId: string; runtime: string; lastSeenAt: Date | null; expiresAt: Date }>>;
  };
}

/**
 * Worker instances that belong to one project's pool and are still alive.
 *
 * "Alive" is the same predicate the platform uses everywhere else: an active,
 * unrevoked session whose lease has not expired. A Worker that stopped
 * heartbeating therefore stops blocking a lifecycle change on its own, and a
 * project with no pool bound has no live instances by definition.
 */
export async function listLiveWorkerInstancesForProject(
  input: { projectId: string; now?: Date },
  dependencies: { db: LiveWorkerInstanceDb } = { db: prisma as unknown as LiveWorkerInstanceDb },
): Promise<LiveWorkerInstance[]> {
  const now = input.now ?? new Date();
  const project = await dependencies.db.project.findUnique({
    where: { id: input.projectId },
    select: { workerPoolId: true },
  });
  if (!project?.workerPoolId) return [];
  const sessions = await dependencies.db.workerPoolSession.findMany({
    where: {
      workerPoolId: project.workerPoolId,
      status: "active",
      revokedAt: null,
      expiresAt: { gt: now },
    },
    select: { instanceId: true, workerPoolId: true, runtime: true, lastSeenAt: true, expiresAt: true },
    orderBy: { lastSeenAt: "desc" },
  });
  return sessions.map((session) => ({
    instanceId: session.instanceId,
    poolId: session.workerPoolId,
    runtime: session.runtime,
    lastSeenAt: session.lastSeenAt,
    expiresAt: session.expiresAt,
  }));
}
