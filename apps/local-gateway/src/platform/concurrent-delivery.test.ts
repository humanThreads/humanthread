import { generateKeyPairSync } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import { syncProjectBindings } from "../model/project-binding-sync";
import type { GatewayDatabase } from "../persistence/sqlite";
import { heartbeatGateway } from "./registration";

const keys = generateKeyPairSync("ed25519");
const publicKey = keys.publicKey.export({ format: "pem", type: "spki" }).toString();
const NODE_ID = "c".repeat(32);
const HA_GROUP_ID = "a".repeat(32);

function database() {
  const values = new Map<string, string>([
    ["platform.nodeId", NODE_ID],
    ["platform.companyId", "company-a"],
    ["platform.haGroupId", HA_GROUP_ID],
    ["platform.installationId", "gateway-installation-a"],
    ["platform.role", "leader"],
    ["platform.endpoint", "http://127.0.0.1:43180"],
    ["platform.lastSequence", "7"],
  ]);
  return {
    values,
    database: {
      transaction: <T>(operation: () => T) => operation(),
      getMeta: (key: string) => values.get(key) ?? null,
      setMeta: (key: string, value: string) => { values.set(key, value); },
      getIdentity: () => null,
      setIdentity: () => undefined,
      pragma: () => 0,
      execute: () => undefined,
      queryOne: () => null,
      queryAll: () => [],
      migrationVersions: () => [],
      close: () => undefined,
    } as GatewayDatabase,
  };
}

describe("concurrent signed platform delivery", () => {
  it("keeps heartbeat and project synchronization in one sequence-ordered queue", async () => {
    const state = database();
    const arrivals: number[] = [];
    let releaseHeartbeat: (() => void) | undefined;
    const heartbeatCanArrive = new Promise<void>((resolve) => {
      releaseHeartbeat = resolve;
    });
    const fetch = vi.fn(async (url: URL | RequestInfo, init?: RequestInit) => {
      const sequence = Number(new Headers(init?.headers).get("x-gateway-sequence"));
      if (String(url).includes("/api/gateway/heartbeat")) await heartbeatCanArrive;
      arrivals.push(sequence);
      return Response.json({ ok: true, result: url instanceof URL && url.pathname.endsWith("project-bindings") ? [] : {} });
    });

    const input = {
      database: state.database,
      apiBaseUrl: "https://platform.internal",
      companyId: "company-a",
      haGroupId: HA_GROUP_ID,
      installationId: "gateway-installation-a",
      role: "leader" as const,
      endpoint: "http://127.0.0.1:43180",
      publicKey,
      privateKey: keys.privateKey,
      fingerprint: `sha256:${"1".repeat(64)}`,
      fetch,
      now: () => new Date("2026-11-02T14:00:00.000Z"),
      nonce: () => crypto.randomUUID(),
    };

    const heartbeat = heartbeatGateway(input);
    const projects = syncProjectBindings({
      database: state.database,
      platformUrl: "https://platform.internal",
      companyId: "company-a",
      haGroupId: HA_GROUP_ID,
      gatewayId: NODE_ID,
      privateKey: keys.privateKey,
      replace: async () => undefined,
      fetch,
    });

    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(arrivals).toEqual([]);
    releaseHeartbeat?.();
    await Promise.all([heartbeat, projects]);

    expect(arrivals).toEqual([8, 9]);
    expect(state.values.get("platform.lastSequence")).toBe("9");
  });
});
