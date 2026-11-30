import { execFileSync } from "node:child_process";

import { buildPublicSnapshot, findPublicSnapshotViolations } from "./public-snapshot.mjs";

/**
 * Optional verification for the curated public (GitHub) snapshot.
 *
 * The public repository has its own history and is not a release gate: release
 * target is internal by default, and a Hong Kong release is only triggered by
 * an explicit user instruction for that release. This tool exists so that,
 * whenever the public snapshot IS refreshed, the published tree can be checked
 * for divergence from the sanitized export of a chosen internal commit.
 *
 * Run from the internal checkout with the GitHub ref already fetched.
 */

/**
 * Files that legitimately exist only in the public repository, typically added
 * during the open-source packaging pass (compliance assets and public site
 * media). They are permitted as extras and are not part of the comparison.
 */
export const PUBLIC_ONLY_ALLOWLIST = [
  "CONTRIBUTING.md",
  "NOTICE",
  "SECURITY.md",
  "THIRD-PARTY-NOTICES.md",
  "main.cjs",
  "preload.cjs",
  "scripts/README.md",
  "apps/web/src/app/components/projects/project-roadmap-progress.tsx",
  "apps/web/src/app/components/public-delivery-demo.integration.test.tsx",
  "apps/web/src/app/components/public-delivery-demo.test.tsx",
  "apps/web/src/app/components/public-delivery-demo.tsx",
  "apps/web/src/app/components/public-home.module.css",
  "apps/web/src/app/help/help.module.css",
];

function defaultExecGit(args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 16 << 20 });
}

function readGithubTree(execGit, githubRef) {
  const listing = execGit(["ls-tree", "-r", "-z", "--name-only", githubRef]).trim().split(/\0|\n/u).filter(Boolean);
  const tree = new Map();
  for (const path of listing) tree.set(path, execGit(["show", `${githubRef}:${path}`]));
  return tree;
}

export function compareSnapshots(expected, actual, allowlist = PUBLIC_ONLY_ALLOWLIST) {
  const missing = [];
  const modified = [];
  const unexpected = [];

  for (const [path, content] of expected) {
    if (!actual.has(path)) { missing.push(path); continue; }
    if (actual.get(path) !== content) modified.push(path);
  }
  for (const path of actual.keys()) {
    if (expected.has(path)) continue;
    if (allowlist.includes(path)) continue;
    unexpected.push(path);
  }

  return {
    equal: missing.length === 0 && modified.length === 0 && unexpected.length === 0,
    missing,
    modified,
    unexpected,
  };
}

export function verifyGithubSnapshot({
  sourceRef = "HEAD",
  githubRef = "refs/remotes/github/main",
  execGit = defaultExecGit,
  allowlist = PUBLIC_ONLY_ALLOWLIST,
} = {}) {
  const expected = buildPublicSnapshot({ execGit, sourceRef });
  const violations = findPublicSnapshotViolations(expected);
  if (violations.length > 0) {
    return { ok: false, reason: "internal_identifiers_in_expected_snapshot", violations };
  }
  const actual = readGithubTree(execGit, githubRef);
  const comparison = compareSnapshots(expected, actual, allowlist);
  return {
    ok: comparison.equal,
    reason: comparison.equal ? "content_equivalent" : "github_snapshot_diverged",
    expectedFiles: expected.size,
    githubFiles: actual.size,
    ...comparison,
  };
}

function formatList(label, items) {
  if (items.length === 0) return "";
  const preview = items.slice(0, 20).map((item) => `  - ${item}`).join("\n");
  const suffix = items.length > 20 ? `\n  ... 其余 ${items.length - 20} 项` : "";
  return `${label}（${items.length}）:\n${preview}${suffix}\n`;
}

const invokedDirectly = process.argv[1]?.endsWith("verify-github-snapshot.mjs");
if (invokedDirectly) {
  const sourceRef = process.argv[2] ?? "HEAD";
  const githubRef = process.argv[3] ?? "refs/remotes/github/main";
  const result = verifyGithubSnapshot({ sourceRef, githubRef });
  if (result.ok) {
    console.log(`GitHub 快照与 ${sourceRef} 的公开内容等价（${result.expectedFiles} 个文件）。`);
  } else {
    console.error(`GitHub 快照门禁未通过：${result.reason}`);
    if (result.violations) console.error(formatList("公开快照仍含内部标识", result.violations.map((v) => `${v.path} (${v.label})`)));
    if (result.missing) console.error(formatList("GitHub 缺失文件", result.missing));
    if (result.modified) console.error(formatList("内容不一致文件", result.modified));
    if (result.unexpected) console.error(formatList("GitHub 多出的文件", result.unexpected));
    process.exitCode = 1;
  }
}
