import { prisma } from "./prisma";

export type WorkerPluginPackageDownloadFacts = {
  objectKey: string;
  sizeBytes: number;
  archiveSha256: string;
  provider: "local" | "oss" | "s3";
  scanStatus: "passed" | "pending_scan";
};

type WorkerPluginPackageRun = {
  status: string;
  leaseExpiresAt: Date | null;
  linuxWorkerPoolSessionId: string | null;
  inputSnapshot: unknown;
};

type WorkerPluginPackageDb = {
  agentRun: {
    findUnique(args: unknown): Promise<WorkerPluginPackageRun | null>;
  };
};

export async function readLinuxWorkerPluginPackage(input: {
  agentRunId: string;
  sessionId: string;
  packageVersionId: string;
  now: Date;
}, db: WorkerPluginPackageDb = prisma as unknown as WorkerPluginPackageDb): Promise<WorkerPluginPackageDownloadFacts | null> {
  if (!/^[a-f0-9]{32}$/u.test(input.packageVersionId)) return null;
  const run = await db.agentRun.findUnique({
    where: { id: input.agentRunId },
    select: {
      status: true,
      leaseExpiresAt: true,
      linuxWorkerPoolSessionId: true,
      inputSnapshot: true,
    },
  });
  if (
    !run
    || run.linuxWorkerPoolSessionId !== input.sessionId
    || !run.leaseExpiresAt
    || run.leaseExpiresAt <= input.now
    || !["claimed", "starting", "running", "waiting_approval", "waiting_tui_interaction"].includes(run.status)
  ) return null;
  const snapshot = record(record(run.inputSnapshot)?.workerExecutionSnapshot);
  const plugin = record(snapshot?.plugin);
  if (plugin?.packageVersionId !== input.packageVersionId) return null;
  const facts = readArchiveFacts(plugin.package);
  return facts?.scanStatus === "passed" ? facts : null;
}

function readArchiveFacts(value: unknown): WorkerPluginPackageDownloadFacts | null {
  const facts = record(value);
  if (
    !facts
    || typeof facts.objectKey !== "string"
    || !facts.objectKey.trim()
    || facts.objectKey.startsWith("/")
    || facts.objectKey.includes("..")
    || !Number.isInteger(facts.sizeBytes)
    || Number(facts.sizeBytes) < 1
    || Number(facts.sizeBytes) > 256 * 1024 * 1024
    || typeof facts.archiveSha256 !== "string"
    || !/^[a-f0-9]{64}$/u.test(facts.archiveSha256)
    || !["local", "oss", "s3"].includes(String(facts.provider))
    || !["passed", "pending_scan"].includes(String(facts.scanStatus))
  ) return null;
  return {
    objectKey: facts.objectKey,
    sizeBytes: Number(facts.sizeBytes),
    archiveSha256: facts.archiveSha256,
    provider: facts.provider as "local" | "oss" | "s3",
    scanStatus: facts.scanStatus as "passed" | "pending_scan",
  };
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}
