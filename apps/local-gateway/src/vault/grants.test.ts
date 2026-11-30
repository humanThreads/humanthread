import { describe, expect, it } from "vitest";

import {
  createCredentialGrantService,
  createWorkerSessionRegistry,
  type CredentialGrantStore,
  type TaskCredentialAssignment,
} from "./grants";

function fixture() {
  const assignments = new Map<string, TaskCredentialAssignment>();
  const credentials = new Map<string, {
    value: string;
    version: number;
    purpose: "database" | "git" | "license" | "mcp" | "other";
  }>();
  const store: CredentialGrantStore = {
    async findAssignment(session) {
      return assignments.get(session) ?? null;
    },
    async readGrantedCredential(input) {
      return credentials.get(`${input.projectId}:${input.name}`) ?? null;
    },
  };
  assignments.set("session-a", {
    workerSessionId: "session-a",
    attemptId: "attempt-a",
    taskId: "task-a",
    projectId: "project-a",
    slotId: "a".repeat(32),
    pluginCredentialScopes: [{ name: "GIT_TOKEN", purpose: "git" as const }],
    credentialRequirements: [{ name: "GIT_TOKEN", purpose: "git", version: 1 }],
  });
  assignments.set("session-b", {
    workerSessionId: "session-b",
    attemptId: "attempt-b",
    taskId: "task-b",
    projectId: "project-a",
    slotId: "b".repeat(32),
    pluginCredentialScopes: [],
    credentialRequirements: [],
  });
  credentials.set("project-a:GIT_TOKEN", { value: "fixture-vault-value", version: 1, purpose: "git" });
  return { assignments, credentials, store, service: createCredentialGrantService(store) };
}

describe("task credential grants", () => {
  it("returns only credentials assigned to the exact worker session, task, project, slot, and attempt", async () => {
    const { service } = fixture();

    await expect(service.request({
      workerSessionId: "session-a",
      attemptId: "attempt-a",
      taskId: "task-a",
      projectId: "project-a",
      slotId: "a".repeat(32),
      credentials: [{ name: "GIT_TOKEN", purpose: "git", version: 1 }],
    })).resolves.toEqual([{ name: "GIT_TOKEN", value: "fixture-vault-value", version: 1 }]);
  });

  it("rejects cross-task, cross-project, slot, attempt, and undeclared credential requests", async () => {
    const { service } = fixture();
    const valid = {
      workerSessionId: "session-a",
      attemptId: "attempt-a",
      taskId: "task-a",
      projectId: "project-a",
      slotId: "a".repeat(32),
      credentials: [{ name: "GIT_TOKEN", purpose: "git", version: 1 }],
    };

    for (const override of [
      { workerSessionId: "session-b" },
      { attemptId: "attempt-b" },
      { taskId: "task-b" },
      { projectId: "project-b" },
      { slotId: "b".repeat(32) },
      { credentials: [{ name: "DB_PASSWORD", purpose: "database", version: 1 }] },
    ]) {
      await expect(service.request({ ...valid, ...override })).rejects.toMatchObject({
        code: "credential_not_granted",
      });
    }
  });

  it("rejects revoked credentials instead of returning an older version", async () => {
    const { credentials, service } = fixture();
    credentials.delete("project-a:GIT_TOKEN");

    await expect(service.request({
      workerSessionId: "session-a",
      attemptId: "attempt-a",
      taskId: "task-a",
      projectId: "project-a",
      slotId: "a".repeat(32),
      credentials: [{ name: "GIT_TOKEN", purpose: "git", version: 1 }],
    })).rejects.toMatchObject({ code: "credential_unavailable" });
  });

  it("keeps raw values inside the gateway when broker proxy mode is requested", async () => {
    const { service } = fixture();

    await expect(service.request({
      workerSessionId: "session-a",
      attemptId: "attempt-a",
      taskId: "task-a",
      projectId: "project-a",
      slotId: "a".repeat(32),
      credentials: [{ name: "GIT_TOKEN", purpose: "git", version: 1 }],
    }, { proxyOnly: true })).resolves.toEqual([
      { name: "GIT_TOKEN", value: "[gateway-proxied]", version: 1 },
    ]);
  });

  it("derives the current task from an opaque worker session token instead of request body claims", async () => {
    const { service } = fixture();
    const sessions = createWorkerSessionRegistry();
    const token = sessions.issue({
      workerSessionId: "session-a",
      attemptId: "attempt-a",
      taskId: "task-a",
      projectId: "project-a",
      slotId: "a".repeat(32),
    }, { ttlMs: 60_000 });

    await expect(sessions.authenticate(`Bearer ${token}`, service)).resolves.toMatchObject({
      workerSessionId: "session-a",
      attemptId: "attempt-a",
      taskId: "task-a",
      projectId: "project-a",
    });
    await expect(sessions.authenticate("Bearer invalid", service)).resolves.toBeNull();
  });

  it("rejects a worker session whose attempt no longer matches the task assignment", async () => {
    const { assignments, service } = fixture();
    const sessions = createWorkerSessionRegistry();
    const token = sessions.issue({
      workerSessionId: "session-a",
      attemptId: "attempt-a",
      taskId: "task-a",
      projectId: "project-a",
      slotId: "a".repeat(32),
    }, { ttlMs: 60_000 });
    assignments.set("session-a", {
      ...assignments.get("session-a")!,
      attemptId: "attempt-b",
    });

    await expect(sessions.authenticate(`Bearer ${token}`, service)).resolves.toBeNull();
  });

  it("rejects a worker session exactly when its explicit lifetime expires", async () => {
    const { service } = fixture();
    let now = Date.parse("2026-10-29T00:00:00.000Z");
    const sessions = createWorkerSessionRegistry({ now: () => new Date(now) });
    const token = sessions.issue({
      workerSessionId: "session-a",
      attemptId: "attempt-a",
      taskId: "task-a",
      projectId: "project-a",
      slotId: "a".repeat(32),
    }, { ttlMs: 1_000 });

    now += 999;
    await expect(sessions.authenticate(`Bearer ${token}`, service)).resolves.toMatchObject({ taskId: "task-a" });
    now += 1;
    await expect(sessions.authenticate(`Bearer ${token}`, service)).resolves.toBeNull();
  });

  it("rotates the worker token when the same logical session is issued again", async () => {
    const { service } = fixture();
    const sessions = createWorkerSessionRegistry();
    const claims = {
      workerSessionId: "session-a",
      attemptId: "attempt-a",
      taskId: "task-a",
      projectId: "project-a",
      slotId: "a".repeat(32),
    };
    const first = sessions.issue(claims, { ttlMs: 60_000 });
    const second = sessions.issue(claims, { ttlMs: 60_000 });

    await expect(sessions.authenticate(`Bearer ${first}`, service)).resolves.toBeNull();
    await expect(sessions.authenticate(`Bearer ${second}`, service)).resolves.toMatchObject({ taskId: "task-a" });
  });

  it("does not let audit failure turn an expected denial into a server error", async () => {
    const { store, service } = fixture();
    store.recordAudit = async () => {
      throw new Error("audit unavailable");
    };

    await expect(service.request({
      workerSessionId: "session-a",
      attemptId: "attempt-a",
      taskId: "task-a",
      projectId: "project-a",
      slotId: "a".repeat(32),
      credentials: [{ name: "DB_PASSWORD", purpose: "database", version: 1 }],
    })).rejects.toMatchObject({ code: "credential_not_granted" });
  });

  it("fails closed when a successful grant cannot be audited", async () => {
    const { store, service } = fixture();
    store.recordAudit = async () => {
      throw new Error("audit unavailable");
    };

    await expect(service.request({
      workerSessionId: "session-a",
      attemptId: "attempt-a",
      taskId: "task-a",
      projectId: "project-a",
      slotId: "a".repeat(32),
      credentials: [{ name: "GIT_TOKEN", purpose: "git", version: 1 }],
    })).rejects.toMatchObject({ code: "credential_audit_failed" });
  });

  it("grants an ordinary project credential without treating it as a plugin manifest scope", async () => {
    const { service } = fixture();

    await expect(service.request({
      workerSessionId: "session-a",
      attemptId: "attempt-a",
      taskId: "task-a",
      projectId: "project-a",
      slotId: "a".repeat(32),
      credentials: [{ name: "GIT_TOKEN", purpose: "git", version: 1 }],
    })).resolves.toEqual([{ name: "GIT_TOKEN", value: "fixture-vault-value", version: 1 }]);
  });

  it("rejects every purpose or version mismatch even when the credential name is assigned", async () => {
    const { service } = fixture();
    const valid = {
      workerSessionId: "session-a",
      attemptId: "attempt-a",
      taskId: "task-a",
      projectId: "project-a",
      slotId: "a".repeat(32),
      credentials: [{ name: "GIT_TOKEN", purpose: "git" as const, version: 1 }],
    };

    for (const credential of [
      { name: "GIT_TOKEN", purpose: "database" as const, version: 1 },
      { name: "GIT_TOKEN", purpose: "git" as const, version: 2 },
    ]) {
      await expect(service.request({ ...valid, credentials: [credential] }))
        .rejects.toMatchObject({ code: "credential_not_granted" });
    }
  });

  it("fails closed when the current vault version differs from the frozen requirement", async () => {
    const { credentials, service } = fixture();
    credentials.set("project-a:GIT_TOKEN", { value: "rotated-value", version: 2, purpose: "git" });

    await expect(service.request({
      workerSessionId: "session-a",
      attemptId: "attempt-a",
      taskId: "task-a",
      projectId: "project-a",
      slotId: "a".repeat(32),
      credentials: [{ name: "GIT_TOKEN", purpose: "git", version: 1 }],
    })).rejects.toMatchObject({ code: "credential_unavailable" });
  });
});
