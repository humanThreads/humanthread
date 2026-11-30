import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const verifierPath = new URL("./verify-offline-bundle.mjs", import.meta.url).pathname;

async function makeBundle(root, entries = { "package.json": '{"name":"@humanthread/local-gateway"}\n', "dist/index.js": "console.log('gateway');\n" }) {
  const source = join(root, "bundle-src");
  for (const [relative, content] of Object.entries(entries)) {
    const path = join(source, relative);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, content, "utf8");
  }
  const bundle = join(root, "humanthread-gateway-0.1.6.tar.gz");
  const result = spawnSync("tar", ["-czf", bundle, "-C", source, "."], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const bytes = await readFile(bundle);
  return { bundle, digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, sizeBytes: bytes.length };
}

async function writeManifest(root, overrides = () => ({})) {
  const { bundle, digest, sizeBytes } = await makeBundle(root);
  const resolved = { bundle, digest, sizeBytes, ...overrides(bundle, digest, sizeBytes) };
  const manifest = {
    schemaVersion: 1,
    artifact: "humanthread-local-gateway",
    version: "0.1.6",
    bundle: "humanthread-gateway-0.1.6.tar.gz",
    sha256: resolved.digest,
    sizeBytes: resolved.sizeBytes,
    createdAt: "2026-11-04T00:00:00.000Z",
  };
  if (resolved.signature) manifest.signature = resolved.signature;
  const manifestPath = join(root, "humanthread-gateway-0.1.6.manifest.json");
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return { ...resolved, manifest, manifestPath };
}

async function fakeCosign(root, exitCode = 0) {
  const bin = join(root, "bin");
  await mkdir(bin, { recursive: true });
  const called = join(root, "cosign-args.txt");
  await writeFile(
    join(bin, "cosign"),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${called}'\nexit ${exitCode}\n`,
    "utf8",
  );
  await chmod(join(bin, "cosign"), 0o755);
  return { bin, called };
}

function runVerifier(root, argumentsList, path) {
  const result = spawnSync(process.execPath, [verifierPath, ...argumentsList], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, PATH: path ? `${path}:/usr/bin:/bin:/usr/sbin:/sbin` : `${process.env.PATH ?? ""}` },
  });
  let verdict = null;
  try {
    verdict = JSON.parse(result.stdout);
  } catch {
    verdict = null;
  }
  return { ...result, verdict };
}

async function withTempRoot(run) {
  const root = await mkdtemp(join(tmpdir(), "humanthread-offline-bundle-"));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("verifies bundle digest, size and layout when no signature is requested", async () => {
  await withTempRoot(async (root) => {
    const fixture = await writeManifest(root);
    const result = runVerifier(root, ["--bundle", fixture.bundle, "--manifest", fixture.manifestPath]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.verdict.code, "offline_bundle_verified");
    assert.equal(result.verdict.sha256, fixture.digest);
    assert.equal(result.verdict.version, "0.1.6");
    assert.equal(result.verdict.sizeBytes, fixture.sizeBytes);
    assert.equal(result.verdict.signature, "skipped");
  });
});

test("fails closed when the bundle digest does not match the manifest", async () => {
  await withTempRoot(async (root) => {
    const fixture = await writeManifest(root, (_bundle, _digest, sizeBytes) => ({
      digest: `sha256:${"a".repeat(64)}`,
      sizeBytes,
    }));
    const result = runVerifier(root, ["--bundle", fixture.bundle, "--manifest", fixture.manifestPath]);
    assert.equal(result.status, 2);
    assert.equal(result.verdict.code, "offline_bundle_digest_mismatch");
  });
});

test("fails closed when the bundle layout is missing the gateway entry point", async () => {
  await withTempRoot(async (root) => {
    const fixture = await writeManifest(root);
    const broken = join(root, "broken.tar.gz");
    const brokenSource = join(root, "broken-src");
    await mkdir(brokenSource, { recursive: true });
    await writeFile(join(brokenSource, "package.json"), "{}\n", "utf8");
    const tar = spawnSync("tar", ["-czf", broken, "-C", brokenSource, "."], { encoding: "utf8" });
    assert.equal(tar.status, 0, tar.stderr);
    const bytes = await readFile(broken);
    const manifest = {
      ...fixture.manifest,
      bundle: "broken.tar.gz",
      sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
      sizeBytes: bytes.length,
    };
    const manifestPath = join(root, "broken.manifest.json");
    await writeFile(manifestPath, `${JSON.stringify(manifest)}\n`, "utf8");
    const result = runVerifier(root, ["--bundle", broken, "--manifest", manifestPath]);
    assert.equal(result.status, 2);
    assert.equal(result.verdict.code, "offline_bundle_layout_invalid");
  });
});

test("fails closed when the required signature file is missing", async () => {
  await withTempRoot(async (root) => {
    const fixture = await writeManifest(root);
    const result = runVerifier(root, [
      "--bundle", fixture.bundle,
      "--manifest", fixture.manifestPath,
      "--require-signature",
    ]);
    assert.equal(result.status, 2);
    assert.equal(result.verdict.code, "offline_signature_missing");
  });
});

test("fails closed when signature verification is required but no verifier exists", async () => {
  await withTempRoot(async (root) => {
    const fixture = await writeManifest(root);
    const signature = join(root, "bundle.sig");
    await writeFile(signature, "signature-fixture\n", "utf8");
    const bin = join(root, "empty-bin");
    await mkdir(bin, { recursive: true });
    const result = runVerifier(root, [
      "--bundle", fixture.bundle,
      "--manifest", fixture.manifestPath,
      "--signature", signature,
      "--require-signature",
    ], bin);
    assert.equal(result.status, 2);
    assert.equal(result.verdict.code, "offline_signature_verifier_missing");
  });
});

test("verifies the signature with cosign when it is available", async () => {
  await withTempRoot(async (root) => {
    const fixture = await writeManifest(root, () => ({
      signature: { method: "cosign", file: "bundle.sig" },
    }));
    const signature = join(root, "bundle.sig");
    await writeFile(signature, "signature-fixture\n", "utf8");
    const key = join(root, "cosign.pub");
    await writeFile(key, "public-key-fixture\n", "utf8");
    const { bin, called } = await fakeCosign(root, 0);
    const result = runVerifier(root, [
      "--bundle", fixture.bundle,
      "--manifest", fixture.manifestPath,
      "--require-signature",
      "--key", key,
    ], bin);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.verdict.signature, "verified");
    assert.equal(result.verdict.signatureMethod, "cosign");
    const argumentsText = await readFile(called, "utf8");
    assert.match(argumentsText, /verify-blob/u);
    assert.match(argumentsText, new RegExp(escapeRegExp(fixture.bundle), "u"));
    assert.match(argumentsText, /--signature/u);
  });
});

test("fails closed when cosign rejects the bundle", async () => {
  await withTempRoot(async (root) => {
    const fixture = await writeManifest(root, () => ({
      signature: { method: "cosign", file: "bundle.sig" },
    }));
    await writeFile(join(root, "bundle.sig"), "signature-fixture\n", "utf8");
    const { bin } = await fakeCosign(root, 1);
    const result = runVerifier(root, [
      "--bundle", fixture.bundle,
      "--manifest", fixture.manifestPath,
      "--require-signature",
    ], bin);
    assert.equal(result.status, 2);
    assert.equal(result.verdict.code, "offline_bundle_signature_verification_failed");
  });
});

test("fails closed when the manifest or bundle is absent", async () => {
  await withTempRoot(async (root) => {
    const missingManifest = runVerifier(root, ["--bundle", join(root, "missing.tar.gz"), "--manifest", join(root, "missing.json")]);
    assert.equal(missingManifest.status, 2);
    assert.equal(missingManifest.verdict.code, "offline_bundle_missing");

    const { bundle } = await makeBundle(root);
    const missing = runVerifier(root, ["--bundle", bundle, "--manifest", join(root, "nope.json")]);
    assert.equal(missing.status, 2);
    assert.equal(missing.verdict.code, "offline_manifest_missing");
  });
});

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
