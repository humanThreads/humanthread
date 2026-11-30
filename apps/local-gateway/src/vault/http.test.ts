import { describe, expect, it } from "vitest";

import { handleCredentialRequest, type CredentialHttpDependencies } from "./http";

function dependencies(): CredentialHttpDependencies {
  return {
    async authenticateWorker(header) {
      return header === "Bearer fixture-session-token"
        ? {
          workerSessionId: "session-a",
          attemptId: "attempt-a",
          taskId: "task-a",
          projectId: "project-a",
          slotId: "a".repeat(32),
        }
        : null;
    },
    async requestCredentialGrant(input) {
      expect(input).toEqual({
        workerSessionId: "session-a",
        attemptId: "attempt-a",
        taskId: "task-a",
        projectId: "project-a",
        slotId: "a".repeat(32),
        credentials: [{ name: "GIT_TOKEN", purpose: "git", version: 1 }],
      });
      return [{ name: "GIT_TOKEN", value: "fixture-vault-value", version: 1 }];
    },
  };
}

function request(body: unknown, authorization = "Bearer fixture-session-token") {
  return new Request("https://gateway.internal/v1/credentials/request", {
    method: "POST",
    headers: {
      authorization,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

const body = {
  credentials: [{ name: "GIT_TOKEN", purpose: "git", version: 1 }],
};

describe("gateway credential HTTP boundary", () => {
  it("authenticates a Worker session and returns only its current task grants", async () => {
    const response = await handleCredentialRequest(request(body), dependencies());

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      grants: [{ name: "GIT_TOKEN", value: "fixture-vault-value", version: 1 }],
    });
  });

  it("rejects missing or invalid Worker authentication before parsing a credential request", async () => {
    for (const authorization of ["", "Bearer invalid", "fixture-session-token"]) {
      const response = await handleCredentialRequest(request(body, authorization), dependencies());
      expect(response.status).toBe(401);
      await expect(response.json()).resolves.toEqual({ ok: false, error: "gateway_worker_unauthorized" });
    }
  });

  it("rejects caller-supplied task scope, empty names, malformed bodies, unknown fields, and wrong methods", async () => {
    const invalidBodies = [
      { ...body, taskId: "task-b" },
      { ...body, projectId: "project-b" },
      { ...body, slotId: "b".repeat(32) },
      { ...body, names: [] },
      { ...body, unknown: true },
    ];
    for (const invalid of invalidBodies) {
      const response = await handleCredentialRequest(request(invalid), dependencies());
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ ok: false, error: "gateway_credential_request_invalid" });
    }
    const malformed = await handleCredentialRequest(new Request("https://gateway.internal/v1/credentials/request", {
      method: "POST",
      headers: {
        authorization: "Bearer fixture-session-token",
        "content-type": "application/json",
      },
      body: "{",
    }), dependencies());
    expect(malformed.status).toBe(400);
    const wrongMethod = await handleCredentialRequest(new Request("https://gateway.internal/v1/credentials/request", {
      headers: { authorization: "Bearer fixture-session-token" },
    }), dependencies());
    expect(wrongMethod.status).toBe(405);
  });

  it("maps denials without leaking values, names, or dependency error messages", async () => {
    const denied = dependencies();
    denied.requestCredentialGrant = async (input) => {
      expect(input).toMatchObject({ taskId: "task-a", projectId: "project-a" });
      throw Object.assign(new Error("fixture-vault-value must not escape"), { code: "credential_not_granted" });
    };
    const response = await handleCredentialRequest(request(body), denied);

    expect(response.status).toBe(403);
    const text = await response.text();
    expect(text).toBe(JSON.stringify({ ok: false, error: "credential_not_granted" }));
    expect(text).not.toContain("fixture-vault-value");
    expect(text).not.toContain("GIT_TOKEN");
  });

  it("rejects the legacy names-only body instead of inferring purpose and version", async () => {
    const response = await handleCredentialRequest(request({ names: ["GIT_TOKEN"] }), dependencies());

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: "gateway_credential_request_invalid",
    });
  });
});
