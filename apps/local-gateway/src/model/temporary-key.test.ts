import { describe, expect, it } from "vitest";

import {
  createInMemoryTemporaryKeyStore,
  createTemporaryKeyRequestRegistry,
  issueTaskModelKey,
  modelKeyScopeMatches,
  revokeTaskModelKey,
  revokeTaskModelKeysForSite,
} from "./temporary-key";

const identity = {
  taskId: "task-1",
  companyId: "company-1",
  gatewayId: "gateway-1",
  haGroupId: "a".repeat(32),
  nodeId: "b".repeat(32),
  projectId: "project-1",
  siteId: "c".repeat(32),
  routeId: "d".repeat(32),
  routeVersion: 1,
  provider: "openai",
  model: "gpt-5.2",
  expiresWithTask: true as const,
};

describe("task model keys", () => {
  it("does not reuse a key and stores only a SHA-256 hash", async () => {
    const store = createInMemoryTemporaryKeyStore();
    const first = await issueTaskModelKey(identity, store);
    const second = await issueTaskModelKey(identity, store);

    expect(first.token).toMatch(/^htmk_[A-Za-z0-9_-]{43}$/u);
    expect(second.token).not.toBe(first.token);
    expect(first.keyHash).toMatch(/^[a-f0-9]{64}$/u);
    expect(JSON.stringify(store.snapshot())).not.toContain(first.token);
    expect(JSON.stringify(store.snapshot())).not.toContain(second.token);
    expect(JSON.stringify(await store.findActive(first.keyHash))).not.toContain(first.token);
  });

  it("revokes only after all in-flight requests settle", async () => {
    const store = createInMemoryTemporaryKeyStore();
    const key = await issueTaskModelKey(identity, store);
    await expect(revokeTaskModelKey({ keyHash: key.keyHash, inFlight: 1 }, store)).resolves.toEqual({
      revoked: false,
      reason: "settlement_pending",
    });
    await expect(revokeTaskModelKey({ keyHash: key.keyHash, inFlight: 0 }, store)).resolves.toEqual({
      revoked: true,
    });
    await expect(revokeTaskModelKey({ keyHash: key.keyHash, inFlight: 0 }, store)).resolves.toEqual({
      revoked: true,
    });
  });

  it("keeps keys active through task blocking and gateway restart until explicit revocation", async () => {
    const store = createInMemoryTemporaryKeyStore();
    const key = await issueTaskModelKey(identity, store);
    expect((await store.findActive(key.keyHash))?.taskId).toBe("task-1");
    expect(store.snapshot()[0]).toMatchObject({ revokedAt: null, expiresWithTask: true });
  });

  it("freezes the complete execution scope and rejects a key replayed outside that scope", async () => {
    const store = createInMemoryTemporaryKeyStore();
    const key = await issueTaskModelKey(identity, store);

    expect(await store.findActive(key.keyHash)).toMatchObject({
      companyId: "company-1",
      haGroupId: "a".repeat(32),
      nodeId: "b".repeat(32),
      projectId: "project-1",
      taskId: "task-1",
      siteId: "c".repeat(32),
      routeId: "d".repeat(32),
      routeVersion: 1,
      provider: "openai",
      model: "gpt-5.2",
    });
    const { expiresWithTask: _expiresWithTask, ...scope } = identity;
    expect(() => modelKeyScopeMatches(store.snapshot()[0]!, {
      ...scope,
      projectId: "project-2",
    })).toThrow(expect.objectContaining({ code: "gateway_model_scope_mismatch" }));
    expect(() => modelKeyScopeMatches(store.snapshot()[0]!, {
      ...scope,
      siteId: "e".repeat(32),
    })).toThrow(expect.objectContaining({ code: "gateway_model_scope_mismatch" }));
    expect(() => modelKeyScopeMatches(store.snapshot()[0]!, {
      ...scope,
      routeId: "f".repeat(32),
    })).toThrow(expect.objectContaining({ code: "gateway_model_scope_mismatch" }));
    expect(() => modelKeyScopeMatches(store.snapshot()[0]!, {
      ...scope,
      model: "gpt-5.2-mini",
    })).toThrow(expect.objectContaining({ code: "gateway_model_scope_mismatch" }));
    expect(() => modelKeyScopeMatches(store.snapshot()[0]!, {
      ...scope,
      haGroupId: "1".repeat(32),
    })).toThrow(expect.objectContaining({ code: "gateway_model_scope_mismatch" }));
  });

  it("revokes every active route key when its site is rotated, disabled, or deleted", async () => {
    const store = createInMemoryTemporaryKeyStore();
    const first = await issueTaskModelKey(identity, store);
    const second = await issueTaskModelKey({ ...identity, taskId: "task-2" }, store);
    const otherSite = await issueTaskModelKey({ ...identity, siteId: "e".repeat(32), routeId: "f".repeat(32) }, store);

    expect(await revokeTaskModelKeysForSite({ siteId: identity.siteId }, store)).toBe(2);
    await expect(store.findActive(first.keyHash)).resolves.toBeNull();
    await expect(store.findActive(second.keyHash)).resolves.toBeNull();
    await expect(store.findActive(otherSite.keyHash)).resolves.toMatchObject({ siteId: "e".repeat(32) });
  });

  it("defers only new claims after site revocation while an outstanding request settles", async () => {
    const store = createInMemoryTemporaryKeyStore();
    const key = await issueTaskModelKey(identity, store);
    const requests = createTemporaryKeyRequestRegistry();
    const lease = requests.claim(key.keyHash);
    const revocation = revokeTaskModelKeysForSite({ siteId: identity.siteId }, store, requests);
    await Promise.resolve();

    await expect(store.findActive(key.keyHash)).resolves.toBeNull();
    expect(() => requests.claim(key.keyHash)).toThrow(expect.objectContaining({ code: "gateway_model_key_revoked" }));
    lease.release();
    await expect(revocation).resolves.toBe(1);
  });
});
