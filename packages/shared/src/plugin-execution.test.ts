import { describe, expect, it } from "vitest";

import {
  pluginExecutionRequestSchema,
  pluginExecutionResultSchema,
  pluginExecutionResumeSchema,
  pluginWorkerCapabilitySchema,
  workerPluginWaitSchema,
} from "./plugin-execution";

const digest = `sha256:${"a".repeat(64)}`;
const capability = {
  packageId: "io.humanthread.examples.video-trim",
  version: "0.1.0",
  digest,
  nodeType: "io.humanthread.examples.video.trim@1",
  protocolVersion: 1,
  healthy: true,
};

describe("plugin execution contracts", () => {
  it("strictly validates a restart handoff for a waiting plugin", () => {
    const resume = {
      resumeToken: "resume_token_1234567890",
      reason: "human_review_required",
      wakeAt: "2099-08-24T08:01:00.000Z",
      state: { step: 3 },
    };

    expect(pluginExecutionResumeSchema.parse(resume)).toEqual(resume);
    expect(pluginExecutionResumeSchema.safeParse({ ...resume, resumeToken: "short" }).success).toBe(false);
    expect(pluginExecutionResumeSchema.safeParse({ ...resume, unexpected: true }).success).toBe(false);
  });
  it("accepts a completed plugin result", () => {
    expect(pluginExecutionResultSchema.parse({
      status: "completed",
      outcome: "success",
      output: { startMs: 10, endMs: 20 },
      artifacts: [],
      effectReceipts: [],
      usage: { durationMs: 10 },
      logs: [{ level: "info", message: "trim completed", occurredAt: "2026-10-27T01:00:00.000Z" }],
    })).toMatchObject({ status: "completed", outcome: "success" });
  });

  it("rejects unknown fields and malformed artifact digests", () => {
    expect(pluginExecutionResultSchema.safeParse({
      status: "completed",
      outcome: "success",
      artifacts: [{ name: "clip.mp4", mimeType: "video/mp4", checksum: "md5:bad", storageRef: "run/output" }],
      unexpected: true,
    }).success).toBe(false);
  });

  it("rejects duplicate artifacts and non-finite usage", () => {
    expect(pluginExecutionResultSchema.safeParse({
      status: "completed",
      outcome: "success",
      artifacts: [
        { name: "clip.mp4", mimeType: "video/mp4", checksum: digest, storageRef: "run/output" },
        { name: "clip.mp4", mimeType: "video/mp4", checksum: digest, storageRef: "run/output" },
      ],
      usage: { costUsd: Number.POSITIVE_INFINITY },
    }).success).toBe(false);
  });

  it("requires an exact package identity in requests and worker capabilities", () => {
    const exactCapability = {
      ...capability,
      isolation: [{ engine: "linux_netns" as const, network: "none" as const, healthy: true }],
    };
    expect(pluginWorkerCapabilitySchema.parse(exactCapability)).toEqual(exactCapability);
    expect(pluginWorkerCapabilitySchema.safeParse({ ...capability, version: "" }).success).toBe(false);
    expect(pluginExecutionRequestSchema.parse({
      protocolVersion: 1,
      requestId: "request-1",
      attemptId: "attempt-1",
      deadlineAt: "2026-10-27T01:00:10.000Z",
      traceId: "trace-1",
      packageId: capability.packageId,
      version: capability.version,
      digest: capability.digest,
      nodeType: capability.nodeType,
      projectGrantId: "b".repeat(32),
      input: { durationMs: 20 },
      config: {},
    })).toMatchObject({ requestId: "request-1", digest });
  });

  it("requires bounded resumable wait details without accepting them on terminal results", () => {
    expect(pluginExecutionResultSchema.safeParse({
      status: "waiting",
      wait: {
        resumeToken: "resume_token_1234567890",
        reason: "human_review_required",
        wakeAt: "2026-10-27T01:01:00.000Z",
      },
    }).success).toBe(true);
    expect(pluginExecutionResultSchema.safeParse({ status: "waiting" }).success).toBe(false);
    expect(pluginExecutionResultSchema.safeParse({
      status: "completed",
      outcome: "success",
      wait: {
        resumeToken: "resume_token_1234567890",
        reason: "invalid",
        wakeAt: "2026-10-27T01:01:00.000Z",
      },
    }).success).toBe(false);
  });

  it("strictly validates the platform handoff for a resumable plugin wait", () => {
    const wait = {
      resumeToken: "resume_token_1234567890",
      reason: "human_review_required",
      wakeAt: "2099-10-28T01:01:00.000Z",
      state: { step: 3 },
    };

    expect(workerPluginWaitSchema.parse(wait)).toEqual(wait);
    expect(workerPluginWaitSchema.safeParse({ ...wait, resumeToken: "short" }).success).toBe(false);
    expect(workerPluginWaitSchema.safeParse({ ...wait, wakeAt: "tomorrow" }).success).toBe(false);
    expect(workerPluginWaitSchema.safeParse({ ...wait, extra: true }).success).toBe(false);
  });
});
