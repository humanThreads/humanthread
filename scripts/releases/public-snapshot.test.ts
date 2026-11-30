import { describe, expect, it } from "vitest";

import {
  buildPublicSnapshot,
  findPublicSnapshotViolations,
  isPublicExcluded,
  looksTextual,
  sanitizePublicText,
} from "./public-snapshot.mjs";
import {
  PUBLIC_ONLY_ALLOWLIST,
  compareSnapshots,
  verifyGithubSnapshot,
} from "./verify-github-snapshot.mjs";

function fakeGit(files: Record<string, string>) {
  return (args: string[]) => {
    if (args[0] === "ls-tree") return Object.keys(files).join("\0");
    const match = /^[^:]+:(.*)$/u.exec(args[1] ?? "");
    if (!match) throw new Error(`unexpected git call: ${args.join(" ")}`);
    const content = files[match[1]];
    if (content === undefined) throw new Error(`missing ${match[1]}`);
    return content;
  };
}

describe("public snapshot export", () => {
  it("excludes client applications and internal-only material", () => {
    expect(isPublicExcluded("apps/local-agent/package.json")).toBe(true);
    expect(isPublicExcluded("apps/mobile-android/www/index.html")).toBe(true);
    expect(isPublicExcluded("apps/desktop-design-preview/src/App.tsx")).toBe(true);
    expect(isPublicExcluded("docs/superpowers/plans/x.md")).toBe(true);
    expect(isPublicExcluded("AGENTS.md")).toBe(true);
    // 中文需求文档与原型属于内部材料：带任务号、里程碑、内网验收记录，
    // 且公开仓里从未存在过这两个目录。
    expect(isPublicExcluded("需求文档/2026-11-30-HT100206-验收记录.md")).toBe(true);
    expect(isPublicExcluded("需求文档")).toBe(true);
    expect(isPublicExcluded("原型设计/本地网关-Web/index.html")).toBe(true);
    expect(isPublicExcluded("apps/web/src/app/page.tsx")).toBe(false);
  });

  it("replaces internal hosts and private addresses", () => {
    expect(sanitizePublicText("https://internal.example.com/openclaw/humanthread.git")).toBe(
      "https://internal.example.com/openclaw/humanthread.git",
    );
    expect(sanitizePublicText("host=internal.example.com")).toBe("host=internal.example.com");
    expect(sanitizePublicText("db=192.0.2.10")).toBe("db=192.0.2.10");
    // 官网是公开地址：README 里的 https://www.humanthread.cn 必须原样保留，
    // 改成 localhost:3000 会让公开 README 指向本机。
    expect(sanitizePublicText('SITE="https://www.humanthread.cn"')).toBe('SITE="https://www.humanthread.cn"');
  });

  it("drops internal identifiers from the built snapshot", () => {
    const execGit = fakeGit({
      "README.md": "See internal.example.com for the internal mirror.",
      Dockerfile: "RUN pnpm config set registry https://internal.example.com/npm/",
      "apps/web/package.json": '{"name":"@humanthread/web"}',
      "apps/local-agent/package.json": '{"name":"@humanthread/local-agent"}',
    });

    const snapshot = buildPublicSnapshot({ execGit, sourceRef: "HEAD" });

    expect([...snapshot.keys()]).toEqual(["README.md", "Dockerfile", "apps/web/package.json"]);
    expect(snapshot.get("README.md")).toBe("See internal.example.com for the internal mirror.");
    // Extension-less text files must be sanitized too.
    expect(snapshot.get("Dockerfile")).toBe("RUN pnpm config set registry https://internal.example.com/npm/");
    expect(findPublicSnapshotViolations(snapshot)).toEqual([]);
  });

  it("treats extension-less files as text and real binaries as opaque", () => {
    expect(looksTextual("Dockerfile")).toBe(true);
    expect(looksTextual("docker/worker/humanthread-dev.Dockerfile")).toBe(true);
    expect(looksTextual("apps/web/public/icon.png")).toBe(false);
    expect(looksTextual("apps/web/public/media/clip.mp4")).toBe(false);
  });

  it("still reports an internal identifier that survives substitution", () => {
    const snapshot = new Map([["notes.md", "seen at internal.example.com"]]);
    expect(findPublicSnapshotViolations(snapshot)).toEqual([
      { path: "notes.md", label: "internal-host" },
    ]);
  });
});

describe("content-equivalence gate", () => {
  const expected = new Map([["README.md", "a"], ["apps/web/package.json", "b"]]);

  it("passes when the GitHub tree matches the client-stripped release content", () => {
    const actual = new Map(expected);
    for (const path of PUBLIC_ONLY_ALLOWLIST) actual.set(path, "public-only");
    expect(compareSnapshots(expected, actual).equal).toBe(true);
  });

  it("fails when GitHub lags, drifts or carries unexpected files", () => {
    const stale = new Map([["README.md", "old"], ["apps/web/package.json", "b"]]);
    expect(compareSnapshots(expected, stale)).toMatchObject({ equal: false, modified: ["README.md"] });

    const incomplete = new Map([["README.md", "a"]]);
    expect(compareSnapshots(expected, incomplete)).toMatchObject({ equal: false, missing: ["apps/web/package.json"] });

    const leaked = new Map(expected);
    leaked.set("apps/local-agent/package.json", "client source");
    expect(compareSnapshots(expected, leaked)).toMatchObject({
      equal: false,
      unexpected: ["apps/local-agent/package.json"],
    });
  });

  it("reports divergence instead of passing when the release commit still carries internal hosts", () => {
    const execGit = fakeGit({ "README.md": "mirror: internal.example.com", "apps/web/package.json": "ok" });
    const result = verifyGithubSnapshot({ execGit, sourceRef: "HEAD", githubRef: "github/main" });
    // Substitution runs first, so the expected tree is clean and this passes on
    // content; the guard exists for cases where substitution cannot run.
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("github_snapshot_diverged");
  });
});
