import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * Reproducible, optional export of the public (GitHub) snapshot from an
 * internal commit. Not a release gate: releases target the internal cluster by
 * default, and a Hong Kong release only happens on an explicit user
 * instruction for that release.
 *
 * The public repository is a curated snapshot, not a mirror: it excludes the
 * client applications and internal-only material, and it replaces internal
 * host names so the public tree never carries the internal network topology.
 * Keeping this here (instead of a throwaway script) is what makes the
 * public-snapshot check reproducible whenever the snapshot is refreshed.
 */

export const PUBLIC_EXCLUDED_PREFIXES = [
  // Client applications: packaged and distributed separately from this repo.
  "apps/local-agent",
  "apps/mobile-android",
  "apps/desktop-design-preview",
  // Internal process and operations material.
  ".humanthread",
  ".superpowers",
  "docs/superpowers",
  "docs/requirements",
  // 中文需求文档与原型：内部任务号、里程碑、验收记录，从未进入公开仓。
  "需求文档",
  "原型设计",
  "docs/releases",
  "docs/verification",
  "docs/operations",
  "docs/roadmap",
  // Internal release automation and production tooling. The snapshot verifier
  // itself stays publishable, so only the uploader is removed here.
  "scripts/releases/upload-release.mjs",
  "scripts/releases/upload-release.sh",
  "scripts/releases/upload-release.bat",
  "scripts/releases/upload-release.test.ts",
  "scripts/worker",
  "scripts/apply-production-secrets.sh",
  "scripts/jenkins-release.sh",
  "scripts/jenkins-pipeline-policy.test.mjs",
  "scripts/jenkins-internal-worker-keys.test.mjs",
  // Binary artifacts that embed internal defaults.
  "apps/web/public/downloads",
];

export const PUBLIC_EXCLUDED_FILES = [
  ".env",
  ".env.dev.local",
  ".env.production.local",
  ".env.test-account.local",
  ".env.npm.local",
  "AGENTS.md",
  "CLAUDE.md",
  "humanthread.yaml",
  "Jenkinsfile",
  "main.cjs",
  "preload.cjs",
  "prisma/seed-humanthread-knowledge.mjs",
];

/**
 * RFC1918 addresses with all four octets. Anchoring each alternative on the
 * full address matters: a three-octet match would rewrite `192.0.2.10` into
 * `192.0.2.10.211` and leave the last octet behind.
 */
export const PRIVATE_ADDRESS_PATTERN_SOURCE =
  String.raw`\b(?:10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2})\b`;

const PRIVATE_ADDRESS_PATTERN = new RegExp(PRIVATE_ADDRESS_PATTERN_SOURCE, "gu");

/**
 * Replacements applied to text files. Patterns are generic on purpose: any
 * internal host or private address is rewritten, so newly added references are
 * sanitized without having to enumerate them here.
 */
export const PUBLIC_TEXT_SUBSTITUTIONS = [
  [/\b[a-z0-9-]+\.luckydcms\.com\b/giu, "internal.example.com"],
  [/\b[a-z0-9-]+\.lucky37\.cn\b/giu, "internal.example.com"],
  [PRIVATE_ADDRESS_PATTERN, "192.0.2.10"],
  [/https:\/\/www\.humanthread\.cn\b/gu, "http://localhost:3000"],
];

/**
 * Deny-list rather than allow-list: extension-less text files such as
 * `Dockerfile` are common here, and missing one silently skips sanitization.
 */
const BINARY_EXTENSIONS = [
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".icns", ".bmp",
  ".zip", ".tar", ".gz", ".tgz", ".jar", ".apk", ".dmg", ".exe", ".msi",
  ".mp3", ".mp4", ".mov", ".webm", ".pdf",
  ".woff", ".woff2", ".ttf", ".otf", ".eot",
  ".so", ".dylib", ".dll", ".node", ".wasm", ".bin",
];

export function isPublicExcluded(path) {
  if (PUBLIC_EXCLUDED_FILES.includes(path)) return true;
  return PUBLIC_EXCLUDED_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

export function looksTextual(path) {
  const lower = path.toLowerCase();
  return !BINARY_EXTENSIONS.some((extension) => lower.endsWith(extension));
}

export function sanitizePublicText(text) {
  let next = text;
  for (const [pattern, replacement] of PUBLIC_TEXT_SUBSTITUTIONS) {
    next = next.replace(pattern, replacement);
  }
  return next;
}

export function buildPublicSnapshot({ execGit, sourceRef }) {
  // `-z` keeps non-ASCII paths verbatim; without it git quotes and escapes
  // them, and `git show` then fails to resolve the path.
  const listing = execGit(["ls-tree", "-r", "-z", "--name-only", sourceRef])
    .trim()
    .split(/\0|\n/u)
    .filter(Boolean)
    .filter((path) => !isPublicExcluded(path));
  const snapshot = new Map();
  for (const path of listing) {
    const content = execGit(["show", `${sourceRef}:${path}`]);
    snapshot.set(path, looksTextual(path) ? sanitizePublicText(content) : content);
  }
  return snapshot;
}

/** Returns the internal identifiers that must never reach the public tree. */
export function findPublicSnapshotViolations(snapshot) {
  const violations = [];
  for (const [path, content] of snapshot) {
    if (typeof content !== "string") continue;
    for (const [pattern, label] of [
      [/\b[a-z0-9-]+\.luckydcms\.com\b/iu, "internal-host"],
      [/\b[a-z0-9-]+\.lucky37\.cn\b/iu, "internal-host"],
      [new RegExp(PRIVATE_ADDRESS_PATTERN_SOURCE, "u"), "private-address"],
    ]) {
      if (pattern.test(content)) violations.push({ path, label });
    }
  }
  return violations;
}

export function writePublicSnapshot(snapshot, outputDirectory) {
  for (const [path, content] of snapshot) {
    const target = join(outputDirectory, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
}

function defaultExecGit(args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 16 << 20 });
}

export function exportPublicSnapshot({ sourceRef = "HEAD", outputDirectory, execGit = defaultExecGit }) {
  const snapshot = buildPublicSnapshot({ execGit, sourceRef });
  const violations = findPublicSnapshotViolations(snapshot);
  if (violations.length > 0) {
    const preview = violations.slice(0, 10).map((item) => `${item.path} (${item.label})`).join(", ");
    throw new Error(`public_snapshot_contains_internal_identifiers: ${preview}`);
  }
  writePublicSnapshot(snapshot, outputDirectory);
  return { fileCount: snapshot.size, outputDirectory };
}
