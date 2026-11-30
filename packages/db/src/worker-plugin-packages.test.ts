import { describe, expect, it, vi } from "vitest";

import { readLinuxWorkerPluginPackage } from "./worker-plugin-packages";

const NOW = new Date("2026-10-27T08:00:00.000Z");
const PACKAGE_VERSION_ID = "c".repeat(32);

function run(overrides: Record<string, unknown> = {}) {
  return {
    status: "running",
    leaseExpiresAt: new Date(NOW.getTime() + 60_000),
    linuxWorkerPoolSessionId: "b".repeat(32),
    inputSnapshot: {
      workerExecutionSnapshot: {
        plugin: {
          packageVersionId: PACKAGE_VERSION_ID,
          package: {
            objectKey: `plugin-packages/${PACKAGE_VERSION_ID}.htplugin`,
            sizeBytes: 4096,
            archiveSha256: "d".repeat(64),
            provider: "s3",
            scanStatus: "passed",
            expiresAt: "2026-10-27T08:01:00.000Z",
          },
        },
      },
    },
    ...overrides,
  };
}

describe("Worker plugin package authorization", () => {
  it("returns exact storage facts only for the package frozen by the active claim", async () => {
    const findUnique = vi.fn().mockResolvedValue(run());
    const facts = await readLinuxWorkerPluginPackage({
      agentRunId: "agent_run_1",
      sessionId: "b".repeat(32),
      packageVersionId: PACKAGE_VERSION_ID,
      now: NOW,
    }, { agentRun: { findUnique } });

    expect(facts).toEqual({
      objectKey: `plugin-packages/${PACKAGE_VERSION_ID}.htplugin`,
      sizeBytes: 4096,
      archiveSha256: "d".repeat(64),
      provider: "s3",
      scanStatus: "passed",
    });
  });

  it.each([
    ["another session", run({ linuxWorkerPoolSessionId: "e".repeat(32) })],
    ["an expired lease", run({ leaseExpiresAt: NOW })],
    ["a different frozen package", run({
      inputSnapshot: {
        workerExecutionSnapshot: {
          plugin: {
            packageVersionId: "e".repeat(32),
            package: {
              objectKey: `plugin-packages/${"e".repeat(32)}.htplugin`,
              sizeBytes: 4096,
              archiveSha256: "d".repeat(64),
              provider: "local",
              scanStatus: "pending_scan",
            },
          },
        },
      },
    })],
    ["unsafe archive facts", run({
      inputSnapshot: {
        workerExecutionSnapshot: {
          plugin: {
            packageVersionId: PACKAGE_VERSION_ID,
            package: {
              objectKey: "../private",
              sizeBytes: 4096,
              archiveSha256: "d".repeat(64),
              provider: "local",
              scanStatus: "pending_scan",
            },
          },
        },
      },
    })],
  ])("rejects %s", async (_label, row) => {
    const findUnique = vi.fn().mockResolvedValue(row);

    await expect(readLinuxWorkerPluginPackage({
      agentRunId: "agent_run_1",
      sessionId: "b".repeat(32),
      packageVersionId: PACKAGE_VERSION_ID,
      now: NOW,
    }, { agentRun: { findUnique } })).resolves.toBeNull();
  });

  it("does not authorize a package whose scan has not passed", async () => {
    const findUnique = vi.fn().mockResolvedValue(run({
      inputSnapshot: {
        workerExecutionSnapshot: {
          plugin: {
            packageVersionId: PACKAGE_VERSION_ID,
            package: {
              objectKey: `plugin-packages/${PACKAGE_VERSION_ID}.htplugin`,
              sizeBytes: 4096,
              archiveSha256: "d".repeat(64),
              provider: "s3",
              scanStatus: "pending_scan",
              expiresAt: "2026-10-27T08:01:00.000Z",
            },
          },
        },
      },
    }));

    await expect(readLinuxWorkerPluginPackage({
      agentRunId: "agent_run_1",
      sessionId: "b".repeat(32),
      packageVersionId: PACKAGE_VERSION_ID,
      now: NOW,
    }, { agentRun: { findUnique } })).resolves.toBeNull();
  });
});
