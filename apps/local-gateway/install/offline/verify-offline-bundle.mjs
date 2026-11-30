#!/usr/bin/env node
/**
 * HumanThread 本地网关：离线安装包校验（plain JS，无需构建）。
 *
 * 用法：
 *   node verify-offline-bundle.mjs \
 *     --bundle <humanthread-gateway-X.Y.Z.tar.gz> \
 *     --manifest <humanthread-gateway-X.Y.Z.manifest.json> \
 *     [--signature <bundle.sig>] [--require-signature] \
 *     [--key <cosign.pub>] [--certificate-identity <id>] [--certificate-oidc-issuer <issuer>]
 *
 * 校验内容（全部 fail closed）：
 *   1. bundle 存在且 manifest 可解析；
 *   2. manifest 的 sha256/sizeBytes 与 bundle 实际一致；
 *   3. bundle 内包含 package.json 与 dist/index.js，且无绝对路径/`..` 路径穿越；
 *   4. 要求签名时，必须找到 cosign 或 notation 并验签成功；找不到验签器同样失败。
 *
 * 退出码：0 = verified；2 = 校验失败（含用法错误）。
 * 注意：本脚本不联网、不改变宿主，只做只读校验；通过后由 install.sh 完成安装。
 */

import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { dirname, isAbsolute, join, normalize, basename } from "node:path";

const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/u;
const VERSION_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/u;

class VerificationError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseArguments(argv) {
  const options = {
    bundle: null,
    manifest: null,
    signature: null,
    requireSignature: false,
    key: null,
    certificateIdentity: null,
    certificateOidcIssuer: null,
  };
  const take = (index, name) => {
    const value = argv[index + 1];
    if (!value) throw new VerificationError("invalid_offline_arguments", `${name} requires a value`);
    return value;
  };
  for (let index = 0; index < argv.length; index += 1) {
    switch (argv[index]) {
      case "--bundle":
        options.bundle = take(index, "--bundle");
        index += 1;
        break;
      case "--manifest":
        options.manifest = take(index, "--manifest");
        index += 1;
        break;
      case "--signature":
        options.signature = take(index, "--signature");
        index += 1;
        break;
      case "--key":
        options.key = take(index, "--key");
        index += 1;
        break;
      case "--certificate-identity":
        options.certificateIdentity = take(index, "--certificate-identity");
        index += 1;
        break;
      case "--certificate-oidc-issuer":
        options.certificateOidcIssuer = take(index, "--certificate-oidc-issuer");
        index += 1;
        break;
      case "--require-signature":
        options.requireSignature = true;
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      default:
        throw new VerificationError("invalid_offline_arguments", `unknown argument: ${argv[index]}`);
    }
  }
  return options;
}

async function sha256Of(path) {
  const bytes = await readFile(path);
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

async function readManifest(path) {
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new VerificationError("offline_manifest_missing", `manifest not found: ${path}`);
  }
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch {
    throw new VerificationError("offline_manifest_invalid", "manifest is not valid JSON");
  }
  if (!isPlainObject(manifest)) {
    throw new VerificationError("offline_manifest_invalid", "manifest must be a JSON object");
  }
  if (manifest.schemaVersion !== 1) {
    throw new VerificationError("offline_manifest_invalid", "manifest.schemaVersion must be 1");
  }
  if (typeof manifest.artifact !== "string" || manifest.artifact.length === 0) {
    throw new VerificationError("offline_manifest_invalid", "manifest.artifact is required");
  }
  if (typeof manifest.version !== "string" || !VERSION_PATTERN.test(manifest.version)) {
    throw new VerificationError("offline_manifest_invalid", "manifest.version must be SemVer");
  }
  if (typeof manifest.sha256 !== "string" || !DIGEST_PATTERN.test(manifest.sha256)) {
    throw new VerificationError("offline_manifest_invalid", "manifest.sha256 must be a sha256 digest");
  }
  if (!Number.isSafeInteger(manifest.sizeBytes) || manifest.sizeBytes <= 0) {
    throw new VerificationError("offline_manifest_invalid", "manifest.sizeBytes must be a positive integer");
  }
  return manifest;
}

function hasCommand(command) {
  const result = spawnSync("sh", ["-c", `command -v ${command}`], { encoding: "utf8" });
  return result.status === 0 && String(result.stdout).trim().length > 0;
}

function verifyStructure(bundle) {
  const listing = spawnSync("tar", ["-tzf", bundle], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (listing.error || listing.status !== 0) {
    throw new VerificationError("offline_bundle_unreadable", "bundle is not a readable tar.gz archive");
  }
  const entries = String(listing.stdout)
    .split("\n")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (entries.length === 0) {
    throw new VerificationError("offline_bundle_layout_invalid", "bundle archive is empty");
  }
  for (const entry of entries) {
    const normalized = normalize(entry).replace(/\\/gu, "/");
    if (isAbsolute(normalized) || normalized.split("/").includes("..")) {
      throw new VerificationError("offline_bundle_layout_invalid", "bundle contains an unsafe path");
    }
  }
  const hasPackageJson = entries.some((entry) => /(?:^|\/)package\.json$/u.test(entry));
  const hasEntryPoint = entries.some((entry) => /(?:^|\/)dist\/index\.js$/u.test(entry));
  if (!hasPackageJson || !hasEntryPoint) {
    throw new VerificationError(
      "offline_bundle_layout_invalid",
      "bundle must contain package.json and dist/index.js",
    );
  }
}

function resolveSignature(options, manifest, bundlePath) {
  const declared = isPlainObject(manifest.signature) ? manifest.signature : null;
  const required = options.requireSignature || declared !== null;
  if (!required) return { required: false, method: null, path: null };
  const file = options.signature ?? (typeof declared?.file === "string" ? join(dirname(bundlePath), declared.file) : null);
  if (!file) {
    throw new VerificationError("offline_signature_missing", "signature is required but no signature file was provided");
  }
  const method = typeof declared?.method === "string" ? declared.method : null;
  if (method !== null && method !== "cosign" && method !== "notation") {
    throw new VerificationError("offline_manifest_invalid", `unsupported signature method: ${method}`);
  }
  return { required: true, method, path: file };
}

function verifySignature(options, signature, bundlePath) {
  const candidates = signature.method ? [signature.method] : ["cosign", "notation"];
  const verifier = candidates.find((candidate) => hasCommand(candidate));
  if (!verifier) {
    throw new VerificationError(
      "offline_signature_verifier_missing",
      "cosign or notation is required to verify the bundle signature",
    );
  }
  let argumentsList;
  if (verifier === "cosign") {
    argumentsList = ["verify-blob", "--signature", signature.path];
    if (options.key) argumentsList.push("--key", options.key);
    if (options.certificateIdentity) {
      argumentsList.push("--certificate-identity", options.certificateIdentity);
    }
    if (options.certificateOidcIssuer) {
      argumentsList.push("--certificate-oidc-issuer", options.certificateOidcIssuer);
    }
    argumentsList.push(bundlePath);
  } else {
    argumentsList = ["verify", bundlePath];
  }
  const result = spawnSync(verifier, argumentsList, { encoding: "utf8" });
  if (result.error || result.status !== 0) {
    throw new VerificationError(
      "offline_bundle_signature_verification_failed",
      `${verifier} rejected the bundle signature`,
    );
  }
  return verifier;
}

async function verify(options) {
  if (!options.bundle) throw new VerificationError("invalid_offline_arguments", "--bundle is required");
  if (!options.manifest) throw new VerificationError("invalid_offline_arguments", "--manifest is required");
  let bundleStat;
  try {
    bundleStat = await stat(options.bundle);
  } catch {
    throw new VerificationError("offline_bundle_missing", `bundle not found: ${options.bundle}`);
  }
  if (!bundleStat.isFile()) {
    throw new VerificationError("offline_bundle_missing", "bundle is not a regular file");
  }
  const manifest = await readManifest(options.manifest);
  if (typeof manifest.bundle === "string" && manifest.bundle.length > 0 && basename(options.bundle) !== manifest.bundle) {
    throw new VerificationError("offline_bundle_name_mismatch", "bundle file name does not match the manifest");
  }
  const digest = await sha256Of(options.bundle);
  if (digest !== manifest.sha256) {
    throw new VerificationError("offline_bundle_digest_mismatch", "bundle sha256 does not match the manifest");
  }
  if (bundleStat.size !== manifest.sizeBytes) {
    throw new VerificationError("offline_bundle_size_mismatch", "bundle size does not match the manifest");
  }
  verifyStructure(options.bundle);
  const signature = resolveSignature(options, manifest, options.bundle);
  let signatureMethod = null;
  if (signature.required) {
    let signatureStat;
    try {
      signatureStat = await stat(signature.path);
    } catch {
      throw new VerificationError("offline_signature_missing", "signature file not found");
    }
    if (!signatureStat.isFile()) {
      throw new VerificationError("offline_signature_missing", "signature is not a regular file");
    }
    signatureMethod = verifySignature(options, signature, options.bundle);
  }
  return {
    schemaVersion: 1,
    code: "offline_bundle_verified",
    status: "verified",
    artifact: manifest.artifact,
    version: manifest.version,
    sha256: digest,
    sizeBytes: bundleStat.size,
    signature: signatureMethod === null ? "skipped" : "verified",
    signatureMethod,
    networkAccess: "none",
  };
}

export async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArguments(argv);
    if (options.help) {
      process.stdout.write(
        "usage: node verify-offline-bundle.mjs --bundle <tar.gz> --manifest <manifest.json> "
        + "[--signature <sig>] [--require-signature] [--key <pub>] "
        + "[--certificate-identity <id>] [--certificate-oidc-issuer <issuer>]\n",
      );
      return 0;
    }
    const verdict = await verify(options);
    process.stdout.write(`${JSON.stringify(verdict, null, 2)}\n`);
    return 0;
  } catch (error) {
    const code = error instanceof VerificationError ? error.code : "offline_bundle_verification_failed";
    const verdict = {
      schemaVersion: 1,
      code,
      status: "failed",
      message: error instanceof Error ? error.message : String(error),
    };
    process.stdout.write(`${JSON.stringify(verdict, null, 2)}\n`);
    process.stderr.write(`${code}\n`);
    return 2;
  }
}

import { pathToFileURL } from "node:url";
const invokedDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  process.exitCode = await main();
}
