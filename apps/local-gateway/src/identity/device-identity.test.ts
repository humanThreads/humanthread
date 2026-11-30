import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ensureDeviceIdentity, publicKeyFingerprint } from "./device-identity";
import { loadOrCreateMasterKey, openGatewayDatabase } from "../persistence/sqlite";

const paths: string[] = [];

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-identity-"));
  paths.push(root);
  return {
    root,
    databasePath: join(root, "gateway.db"),
    masterKey: await loadOrCreateMasterKey(root),
  };
}

afterEach(async () => {
  await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("gateway device identity", () => {
  it("normalizes public-key PEM before calculating a fingerprint", () => {
    const { publicKey } = generateKeyPairSync("ed25519");
    const pem = publicKey.export({ format: "pem", type: "spki" }).toString();

    expect(publicKeyFingerprint(pem)).toBe(publicKeyFingerprint(`${pem.trim()}\r\n`));
  });

  it("generates an Ed25519 identity once and preserves it with encrypted private material", async () => {
    const { root, databasePath, masterKey } = await fixture();
    const firstDatabase = await openGatewayDatabase({
      path: databasePath,
      mode: "single",
      dataDir: root,
    });
    const first = ensureDeviceIdentity({
      database: firstDatabase,
      masterKey,
      installationId: "installation-1",
    });
    expect(first.nodeId).toMatch(/^[a-f0-9]{32}$/u);
    expect(first.publicKey).toContain("BEGIN PUBLIC KEY");
    expect(first.encryptedPrivateKey).not.toContain("BEGIN PRIVATE KEY");
    expect(masterKey.decrypt(first.encryptedPrivateKey)).toContain("BEGIN PRIVATE KEY");
    expect(publicKeyFingerprint(first.publicKey)).toMatch(/^sha256:[a-f0-9]{64}$/u);
    firstDatabase.close();

    const secondDatabase = await openGatewayDatabase({
      path: databasePath,
      mode: "single",
      dataDir: root,
    });
    const second = ensureDeviceIdentity({
      database: secondDatabase,
      masterKey,
      installationId: "installation-2",
    });
    expect(second).toEqual(first);
    secondDatabase.close();

    if (process.platform !== "win32") {
      expect((await stat(join(root, "master.key"))).mode & 0o777).toBe(0o600);
    }
  });

  it("refuses to start with existing identity material that cannot be decrypted", async () => {
    const { root, databasePath, masterKey } = await fixture();
    const database = await openGatewayDatabase({
      path: databasePath,
      mode: "single",
      dataDir: root,
    });
    database.setIdentity({
      nodeId: "a".repeat(32),
      publicKey: "fixture-public-key",
      encryptedPrivateKey: "invalid-ciphertext",
    });

    expect(() => ensureDeviceIdentity({
      database,
      masterKey,
      installationId: "installation-1",
    })).toThrow(/Encrypted gateway value/u);
    database.close();
  });
});
