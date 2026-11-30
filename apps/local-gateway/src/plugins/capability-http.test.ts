import { describe, expect, it, vi } from "vitest";

import {
  handleCapabilityRequest,
  type CapabilityHttpDependencies,
} from "./capability-http";

function request(body: unknown, authorization = "Bearer fixture-session-token") {
  return new Request("https://gateway.internal/v1/plugins/capabilities", {
    method: "POST",
    headers: {
      authorization,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

function dependencies(
  invoke: CapabilityHttpDependencies["broker"]["invoke"] = async () => ({ ok: true }),
): CapabilityHttpDependencies {
  return {
    authenticateWorker: async (authorization) => authorization === "Bearer fixture-session-token"
      ? {
        workerSessionId: "session-a",
        attemptId: "attempt-a",
        taskId: "task-a",
        projectId: "project-a",
        slotId: "a".repeat(32),
      }
      : null,
    resolvePluginScope: async (worker) => worker.taskId === "task-a"
      ? {
        pluginId: "io.humanthread.fixture@1.0.0",
        grantedCredentials: ["GIT_TOKEN"],
        declaredCredentials: ["GIT_TOKEN"],
        credentialScopes: [{ name: "GIT_TOKEN", purpose: "git" }],
      }
      : null,
    getCredential: async ({ credential }) => credential === "GIT_TOKEN"
      ? { value: "fixture-vault-value", version: 1, purpose: "git" }
      : null,
    broker: { invoke },
  };
}

const body = {
  capability: "credential.use" as const,
  credential: "GIT_TOKEN",
  request: { operation: "git.fetch" },
};

describe("plugin capability HTTP boundary", () => {
  it("requires an authenticated Worker session before resolving any capability", async () => {
    for (const authorization of ["", "Bearer invalid", "fixture-session-token"]) {
      const response = await handleCapabilityRequest(request(body, authorization), dependencies());
      expect(response.status).toBe(401);
      await expect(response.json()).resolves.toEqual({
        ok: false,
        error: "gateway_worker_unauthorized",
      });
    }
  });

  it("rejects caller-supplied task, project, plugin, attempt, slot, and inherited environment", async () => {
    for (const field of ["taskId", "projectId", "pluginId", "attemptId", "slotId"]) {
      const response = await handleCapabilityRequest(request({
        ...body,
        [field]: field === "slotId" ? "b".repeat(32) : "forged",
      }), dependencies());
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        ok: false,
        error: "gateway_capability_request_invalid",
      });
    }
    const inherited = await handleCapabilityRequest(request({
      ...body,
      inheritedEnvironment: { GIT_TOKEN: "fixture-vault-value" },
    }), dependencies());
    expect(inherited.status).toBe(400);
    expect(await inherited.text()).not.toContain("fixture-vault-value");
  });

  it("rejects a session with no trusted plugin scope", async () => {
    const response = await handleCapabilityRequest(request(body, "Bearer unavailable"), dependencies());
    expect(response.status).toBe(401);
  });

  it("returns a brokered result without credential material", async () => {
    const response = await handleCapabilityRequest(request(body), dependencies(async () => ({
      ok: true,
      value: "fixture-vault-value",
    })));

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const text = await response.text();
    expect(text).not.toContain("fixture-vault-value");
    expect(JSON.parse(text)).toEqual({ ok: true, result: { ok: true, value: "[credential-brokered]" } });
  });

  it("rejects a credential outside the frozen plugin manifest scope", async () => {
    const response = await handleCapabilityRequest(request({
      ...body,
      credential: "DB_PASSWORD",
    }), {
      ...dependencies(),
      resolvePluginScope: async () => ({
        pluginId: "io.humanthread.fixture@1.0.0",
        grantedCredentials: ["GIT_TOKEN", "DB_PASSWORD"],
        declaredCredentials: ["GIT_TOKEN"],
        credentialScopes: [{ name: "GIT_TOKEN", purpose: "git" }],
      }),
    });
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: "plugin_credential_scope_mismatch",
    });
  });

  it("passes the decrypted value only to the broker executor and audits brokerage without returning it", async () => {
    let received: Record<string, unknown> | null = null;
    const response = await handleCapabilityRequest(request(body), {
      ...dependencies(async (input) => {
        received = input;
        return { ok: true, value: input.credentialValue };
      }),
      broker: {
        grantedCredentials: [],
        invoke: async (input) => {
          received = input;
          return { ok: true, value: input.credentialValue };
        },
      },
      getCredential: async () => ({ value: "fixture-vault-value", version: 2, purpose: "git" }),
    });

    expect(response.status).toBe(200);
    expect(received).toMatchObject({
      credential: "GIT_TOKEN",
      credentialValue: "fixture-vault-value",
      taskId: "task-a",
    });
    const text = await response.text();
    expect(text).not.toContain("fixture-vault-value");
    expect(text).not.toContain("GIT_TOKEN");
  });

  it("rejects an unavailable credential before invoking the broker executor", async () => {
    const invoke = vi.fn(async () => ({ ok: true }));
    const response = await handleCapabilityRequest(request(body), {
      ...dependencies(invoke),
      getCredential: async () => null,
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: "plugin_credential_forbidden",
    });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("requires the credential purpose to match the trusted plugin slot exactly", async () => {
    const invoke = vi.fn(async () => ({ ok: true }));
    const mismatched = dependencies(invoke);
    mismatched.getCredential = async () => ({
      value: "fixture-vault-value",
      version: 1,
      purpose: "database",
    });

    const response = await handleCapabilityRequest(request(body), mismatched);

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: "plugin_credential_scope_mismatch",
    });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("resolves the purpose of each credential instead of reusing the first plugin slot", async () => {
    const received: Array<Record<string, unknown>> = [];
    const trusted = dependencies(async (input) => {
      received.push(input);
      return { ok: true };
    });
    trusted.resolvePluginScope = async () => ({
      pluginId: "io.humanthread.fixture@1.0.0",
      grantedCredentials: ["GIT_TOKEN", "DB_PASSWORD"],
      declaredCredentials: ["GIT_TOKEN", "DB_PASSWORD"],
      credentialScopes: [
        { name: "GIT_TOKEN", purpose: "git" },
        { name: "DB_PASSWORD", purpose: "database" },
      ],
    });
    trusted.getCredential = async ({ credential }) => credential === "DB_PASSWORD"
      ? { value: "fixture-database-value", version: 3, purpose: "database" }
      : null;

    const response = await handleCapabilityRequest(request({
      ...body,
      credential: "DB_PASSWORD",
    }), trusted);

    expect(response.status).toBe(200);
    expect(received).toEqual([expect.objectContaining({
      credential: "DB_PASSWORD",
      credentialValue: "fixture-database-value",
    })]);
    expect(await response.text()).not.toContain("fixture-database-value");
  });

  it("audits the brokerage before passing the credential to the executor", async () => {
    const order: string[] = [];
    const response = await handleCapabilityRequest(request(body), {
      ...dependencies(async () => {
        order.push("executor");
        return { ok: true };
      }),
      auditBroker: async () => {
        order.push("audit");
      },
    });

    expect(response.status).toBe(200);
    expect(order).toEqual(["audit", "executor"]);
  });

  it("does not call the executor when auditing the brokerage fails", async () => {
    const invoke = vi.fn(async () => ({ ok: true }));
    const response = await handleCapabilityRequest(request(body), {
      ...dependencies(invoke),
      auditBroker: async () => {
        throw new Error("fixture-vault-value must not escape");
      },
    });
    expect(response.status).toBe(403);
    const text = await response.text();
    expect(text).toBe(JSON.stringify({
      ok: false,
      error: "plugin_credential_forbidden",
    }));
    expect(text).not.toContain("fixture-vault-value");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("reports an unconfigured plugin executor as unavailable instead of a credential denial", async () => {
    const response = await handleCapabilityRequest(request(body), {
      ...dependencies(async () => {
        throw new Error("executor_not_configured");
      }),
    });

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: "executor_not_configured",
    });
  });
});
