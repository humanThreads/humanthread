import { describe, expect, it } from "vitest";

import {
  createCredentialEncryptionKey,
  credentialValueFingerprint,
  decryptCredential,
  encryptCredential,
} from "./crypto";

const scope = {
  companyId: "company-a",
  projectId: "project-a",
  name: "GIT_TOKEN",
  version: 1,
};
const keyMaterial = "fixture-credential-key-material-32";

describe("environment credential encryption", () => {
  it("encrypts with unique nonces and authenticated company, project, name, and version scope", () => {
    const key = createCredentialEncryptionKey(keyMaterial);
    const first = encryptCredential("fixture-vault-value", scope, key);
    const second = encryptCredential("fixture-vault-value", scope, key);

    expect(first).toMatchObject({ keyVersion: 1 });
    expect(first.ciphertext).not.toContain("fixture-vault-value");
    expect(first.nonce).not.toBe(second.nonce);
    expect(first.ciphertext).not.toBe(second.ciphertext);
    expect(decryptCredential(first, scope, key)).toBe("fixture-vault-value");
  });

  it("rejects decryption when any authenticated scope field changes", () => {
    const key = createCredentialEncryptionKey(keyMaterial);
    const envelope = encryptCredential("fixture-vault-value", scope, key);

    for (const changed of [
      { ...scope, companyId: "company-b" },
      { ...scope, projectId: "project-b" },
      { ...scope, name: "DB_PASSWORD" },
      { ...scope, version: 2 },
    ]) {
      expect(() => decryptCredential(envelope, changed, key)).toThrow(/authentication/u);
    }
  });

  it("fails closed for malformed keys and envelopes without returning plaintext", () => {
    expect(() => createCredentialEncryptionKey("short")).toThrow(/32 bytes/u);
    const key = createCredentialEncryptionKey(keyMaterial);
    expect(() => decryptCredential({
      algorithm: "aes-256-gcm",
      keyVersion: 1,
      nonce: "invalid",
      tag: "invalid",
      ciphertext: "invalid",
    }, scope, key)).toThrow(/envelope/u);
  });

  it("derives scope-specific value fingerprints that cannot correlate equal values across companies, projects, or keys", () => {
    const key = createCredentialEncryptionKey(keyMaterial);
    const value = "fixture-shared-value";
    const baseline = credentialValueFingerprint(value, scope, key);

    expect(baseline).toMatch(/^hmacv1:[a-f0-9]{64}$/u);
    expect(credentialValueFingerprint(value, scope, key)).toBe(baseline);
    expect(credentialValueFingerprint(value, { ...scope, companyId: "company-b" }, key)).not.toBe(baseline);
    expect(credentialValueFingerprint(value, { ...scope, projectId: "project-b" }, key)).not.toBe(baseline);
    expect(credentialValueFingerprint(value, { ...scope, name: "DB_PASSWORD" }, key)).not.toBe(baseline);
    expect(credentialValueFingerprint(
      value,
      scope,
      createCredentialEncryptionKey("fixture-other-credential-key-material-32"),
    )).not.toBe(baseline);
  });
});
