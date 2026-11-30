import { describe, expect, it } from "vitest";

import {
  ABANDONED_ATTEMPT_GRACE_MS,
  isAttemptAbandonedByWorker,
  isWorkerProcessStillAlive,
} from "./worker-process";

const PROCESS_EPOCH = "9".repeat(32);
const NOW = new Date("2026-10-14T08:00:00.000Z");

function identity(overrides: {
  run?: Partial<{ linuxWorkerPoolSessionId: string | null; workerProcessEpoch: string | null; status: string }>;
  session?: Partial<{ id: string; processEpoch: string | null; status: string; revokedAt: Date | null; expiresAt: Date }> | null;
  processEpoch?: string;
} = {}) {
  const session = overrides.session === null ? null : {
    id: overrides.session?.id ?? "c".repeat(32),
    processEpoch: overrides.session?.processEpoch === undefined ? PROCESS_EPOCH : overrides.session.processEpoch,
    status: overrides.session?.status ?? "active",
    revokedAt: overrides.session?.revokedAt ?? null,
    expiresAt: overrides.session?.expiresAt ?? new Date("2026-10-14T08:10:00.000Z"),
  };
  return {
    run: {
      linuxWorkerPoolSessionId: overrides.run?.linuxWorkerPoolSessionId === undefined ? "c".repeat(32) : overrides.run.linuxWorkerPoolSessionId,
      workerProcessEpoch: overrides.run?.workerProcessEpoch === undefined ? PROCESS_EPOCH : overrides.run.workerProcessEpoch,
      status: overrides.run?.status ?? "waiting_tui_interaction",
    },
    session,
    processEpoch: overrides.processEpoch ?? PROCESS_EPOCH,
    now: NOW,
  };
}

describe("worker process liveness", () => {
  it("treats a reconnect from the same process generation as alive even after the lease expired", () => {
    expect(isWorkerProcessStillAlive(identity())).toBe(true);
  });

  it("treats a different process generation as a replaced process", () => {
    expect(isWorkerProcessStillAlive(identity({ processEpoch: "8".repeat(32) }))).toBe(false);
  });

  it("rejects a session that is missing, revoked, or past its own expiry", () => {
    expect(isWorkerProcessStillAlive(identity({ session: null }))).toBe(false);
    expect(isWorkerProcessStillAlive(identity({ session: { revokedAt: NOW } }))).toBe(false);
    expect(isWorkerProcessStillAlive(identity({ session: { status: "revoked" } }))).toBe(false);
    expect(isWorkerProcessStillAlive(identity({ session: { expiresAt: new Date("2026-10-14T07:59:59.000Z") } }))).toBe(false);
  });

  it("rejects a run that belongs to another session or another generation", () => {
    expect(isWorkerProcessStillAlive(identity({ run: { linuxWorkerPoolSessionId: "d".repeat(32) } }))).toBe(false);
    expect(isWorkerProcessStillAlive(identity({ run: { workerProcessEpoch: "7".repeat(32) } }))).toBe(false);
  });

  it("rejects a run that already reached a terminal state", () => {
    expect(isWorkerProcessStillAlive(identity({ run: { status: "orphaned" } }))).toBe(false);
    expect(isWorkerProcessStillAlive(identity({ run: { status: "succeeded" } }))).toBe(false);
  });
});

describe("worker attempt abandonment", () => {
  const abandoned = (overrides: {
    runStatus?: string;
    terminalAttemptEventAt?: Date | null;
    graceMs?: number;
  } = {}) => isAttemptAbandonedByWorker({
    runStatus: overrides.runStatus ?? "running",
    terminalAttemptEventAt: overrides.terminalAttemptEventAt === undefined
      ? new Date(NOW.getTime() - ABANDONED_ATTEMPT_GRACE_MS)
      : overrides.terminalAttemptEventAt,
    now: NOW,
    ...(overrides.graceMs === undefined ? {} : { graceMs: overrides.graceMs }),
  });

  // A Worker process can be alive and still have quit one Attempt: it emitted the
  // terminal stage event and the result never landed. The process check alone
  // keeps such a run leased forever, which is exactly the stall this catches.
  it("treats a terminal attempt event older than the grace window as abandoned", () => {
    expect(abandoned()).toBe(true);
    expect(abandoned({ terminalAttemptEventAt: new Date(NOW.getTime() - ABANDONED_ATTEMPT_GRACE_MS - 1) })).toBe(true);
  });

  it("keeps an attempt whose terminal result may still be in flight", () => {
    expect(abandoned({ terminalAttemptEventAt: new Date(NOW.getTime() - 1_000) })).toBe(false);
    expect(abandoned({ terminalAttemptEventAt: NOW })).toBe(false);
  });

  it("needs terminal evidence and an active run before calling an attempt abandoned", () => {
    expect(abandoned({ terminalAttemptEventAt: null })).toBe(false);
    expect(abandoned({ runStatus: "orphaned" })).toBe(false);
    expect(abandoned({ runStatus: "succeeded" })).toBe(false);
  });
});
