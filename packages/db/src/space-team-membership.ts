import {
  createSpaceTeamMembershipId,
  spaceTeamSubjectKey,
  type SpaceTeamSubjectType,
} from "./space-team";

export interface SpaceTeamMembershipRecord {
  id: string;
  spaceId: string;
  teamId: string;
  subjectType: SpaceTeamSubjectType;
  subjectKey: string;
  subjectId: string;
  role: string;
  status: string;
}

export interface SpaceTeamMembershipStore {
  listByTeam(spaceId: string, teamId: string): Promise<SpaceTeamMembershipRecord[]>;
  listBySubject(spaceId: string, subjectType: SpaceTeamSubjectType, subjectKey: string): Promise<SpaceTeamMembershipRecord[]>;
  listBySpace(spaceId: string): Promise<SpaceTeamMembershipRecord[]>;
  assertTeamInSpace(input: { spaceId: string; teamId: string }): Promise<boolean>;
  insert(row: SpaceTeamMembershipRecord): Promise<void>;
  remove(input: { spaceId: string; id: string; teamId: string }): Promise<boolean>;
}

function assertSubjectType(value: string): asserts value is SpaceTeamSubjectType {
  if (value !== "human" && value !== "agent") throw new Error(`unsupported subject type: ${value}`);
}

/**
 * Join a subject to a team. Re-joining is idempotent: the membership id is
 * derived from (team, type, subject) so a retry cannot create a second row.
 * Belonging to a team never grants project permissions; it is organisation only.
 */
export async function assignSpaceTeamSubject(
  input: { spaceId: string; teamId: string; subjectType: SpaceTeamSubjectType; subjectId: string; role?: string },
  store: SpaceTeamMembershipStore,
): Promise<SpaceTeamMembershipRecord> {
  assertSubjectType(input.subjectType);
  if (!input.subjectId.trim()) throw new Error("subject id is required");
  const teamExists = await store.assertTeamInSpace({ spaceId: input.spaceId, teamId: input.teamId });
  if (!teamExists) throw new Error("team not found in this space");

  const subjectKey = spaceTeamSubjectKey(input.subjectType, input.subjectId);
  const existing = (await store.listBySubject(input.spaceId, input.subjectType, subjectKey))
    .find((row) => row.teamId === input.teamId);
  if (existing) return existing;

  const row: SpaceTeamMembershipRecord = {
    id: createSpaceTeamMembershipId(input.teamId, input.subjectType, input.subjectId),
    spaceId: input.spaceId,
    teamId: input.teamId,
    subjectType: input.subjectType,
    subjectKey,
    subjectId: input.subjectId,
    role: input.role ?? "member",
    status: "active",
  };
  await store.insert(row);
  return row;
}

export async function removeSpaceTeamSubject(
  input: { spaceId: string; membershipId: string },
  store: SpaceTeamMembershipStore,
): Promise<void> {
  const rows = await store.listBySpace(input.spaceId);
  const target = rows.find((row) => row.id === input.membershipId);
  if (!target) throw new Error("membership not found in this space");
  // Only this team's row is removed; other teams keep their membership.
  await store.remove({ spaceId: input.spaceId, id: target.id, teamId: target.teamId });
}

/** Every team a subject belongs to, so multi-membership is visible in one lookup. */
export async function listSubjectTeams(
  input: { spaceId: string; subjectType: SpaceTeamSubjectType; subjectId: string },
  store: SpaceTeamMembershipStore,
): Promise<SpaceTeamMembershipRecord[]> {
  assertSubjectType(input.subjectType);
  const key = spaceTeamSubjectKey(input.subjectType, input.subjectId);
  return store.listBySubject(input.spaceId, input.subjectType, key);
}

/**
 * Subjects that belong to no team. Membership is not required, so this list is a
 * normal view rather than an error state.
 */
export async function findFreeSubjects(
  input: {
    spaceId: string;
    humans: readonly { id: string }[];
    agents: readonly { id: string }[];
  },
  store: SpaceTeamMembershipStore,
): Promise<{ humans: string[]; agents: string[] }> {
  const rows = await store.listBySpace(input.spaceId);
  const joined = new Set(rows.map((row) => `${row.subjectType}\0${row.subjectKey}`));
  const isFree = (type: SpaceTeamSubjectType, id: string) => !joined.has(`${type}\0${spaceTeamSubjectKey(type, id)}`);
  return {
    humans: input.humans.filter((item) => isFree("human", item.id)).map((item) => item.id),
    agents: input.agents.filter((item) => isFree("agent", item.id)).map((item) => item.id),
  };
}
