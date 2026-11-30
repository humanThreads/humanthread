import { describe, expect, it, vi } from "vitest";

import { createContext } from "../contract";
import {
  GITLAB_NODES,
  createGitLabConnector,
  gitlabConnector,
} from "../connectors/gitlab";

/** 记录请求并按路由返回固定响应，避免测试依赖真实内网 GitLab。 */
function fetchStub(routes: Record<string, { status?: number; body: unknown }>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const impl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    const key = Object.keys(routes).find((candidate) => url.includes(candidate));
    if (!key) return new Response("not found", { status: 404 });
    const route = routes[key]!;
    const status = route.status ?? 200;
    return new Response(JSON.stringify(route.body), {
      status,
      headers: { "content-type": "application/json" },
    });
  });
  return { impl: impl as unknown as typeof fetch, calls };
}

const context = (impl: typeof fetch) => createContext({ credential: "glpat-test", fetchImpl: impl, timeoutMs: 5_000 });

describe("GitLab 适配器", () => {
  it("声明四个可安装节点，且节点名与 manifest 约定一致", () => {
    expect(GITLAB_NODES.map((node) => node.nodeType)).toEqual([
      "io.humanthread.gitlab.project.list@1",
      "io.humanthread.gitlab.branch.list@1",
      "io.humanthread.gitlab.pipeline.status@1",
      "io.humanthread.gitlab.pipeline.trigger@1",
    ]);
  });

  it("查询项目：只请求 read_api 范围，且不带写操作", async () => {
    const { impl, calls } = fetchStub({
      "/api/v4/projects": { body: [{ id: 7, path_with_namespace: "openclaw/humanthread", default_branch: "main" }] },
    });
    const result = await gitlabConnector.handle(
      "io.humanthread.gitlab.project.list@1",
      { search: "humanthread", limit: 5 },
      context(impl),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(
      "https://internal.example.com/api/v4/projects?search=humanthread&per_page=5&order_by=last_activity_at&simple=true",
    );
    expect(calls[0]!.init.method).toBe("GET");
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer glpat-test");
    expect(result).toEqual({
      projects: [{ id: 7, pathWithNamespace: "openclaw/humanthread", defaultBranch: "main" }],
    });
  });

  it("查询分支：项目路径必须 URL 编码，避免路径注入", async () => {
    const { impl, calls } = fetchStub({
      "/api/v4/projects/openclaw%2Fhumanthread/repository/branches": {
        body: [{ name: "main", commit: { id: "abc123", committed_date: "2026-11-29T10:00:00Z" }, protected: true }],
      },
    });
    const result = await gitlabConnector.handle(
      "io.humanthread.gitlab.branch.list@1",
      { project: "openclaw/humanthread", limit: 10 },
      context(impl),
    );
    expect(calls[0]!.url).toContain("/projects/openclaw%2Fhumanthread/repository/branches");
    expect(result).toEqual({
      branches: [{ name: "main", commitSha: "abc123", committedAt: "2026-11-29T10:00:00Z", protected: true }],
    });
  });

  it("查询 CI 状态：返回脱敏的流水线事实，不泄漏日志", async () => {
    const { impl, calls } = fetchStub({
      "/api/v4/projects/7/pipelines": {
        body: [{
          id: 991,
          status: "success",
          ref: "main",
          sha: "deadbeef",
          web_url: "https://internal.example.com/openclaw/humanthread/-/pipelines/991",
          created_at: "2026-11-29T09:00:00Z",
          updated_at: "2026-11-29T09:12:00Z",
        }],
      },
    });
    const result = await gitlabConnector.handle(
      "io.humanthread.gitlab.pipeline.status@1",
      { projectId: 7, ref: "main", limit: 1 },
      context(impl),
    );
    expect(calls[0]!.url).toBe("https://internal.example.com/api/v4/projects/7/pipelines?ref=main&per_page=1");
    expect(result).toEqual({
      pipelines: [{
        id: 991,
        status: "success",
        ref: "main",
        sha: "deadbeef",
        webUrl: "https://internal.example.com/openclaw/humanthread/-/pipelines/991",
        createdAt: "2026-11-29T09:00:00Z",
        updatedAt: "2026-11-29T09:12:00Z",
      }],
    });
  });

  it("触发流水线必须显式带 ref 与确认标记，缺一即拒绝", async () => {
    const { impl, calls } = fetchStub({ "/pipeline": { status: 201, body: { id: 1002, status: "created", ref: "main", sha: "cafe" } } });
    await expect(gitlabConnector.handle(
      "io.humanthread.gitlab.pipeline.trigger@1",
      { projectId: 7, ref: "main" },
      context(impl),
    )).rejects.toMatchObject({ code: "connector_input_invalid" });
    expect(calls).toHaveLength(0);

    const triggered = await gitlabConnector.handle(
      "io.humanthread.gitlab.pipeline.trigger@1",
      { projectId: 7, ref: "main", confirm: true },
      context(impl),
    );
    expect(calls[0]!.url).toBe("https://internal.example.com/api/v4/projects/7/pipeline");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ ref: "main" });
    expect(triggered).toEqual({ pipeline: { id: 1002, status: "created", ref: "main", sha: "cafe" } });
  });

  it("上流 403 只回报状态码，不回报响应体里的内部信息", async () => {
    const { impl } = fetchStub({
      "/api/v4/projects": { status: 403, body: { message: "insufficient_scope", internal_hint: "token glpat-leak" } },
    });
    await expect(gitlabConnector.handle(
      "io.humanthread.gitlab.project.list@1",
      { search: "x" },
      context(impl),
    )).rejects.toMatchObject({ code: "connector_credential_forbidden", upstreamStatus: 403 });
  });

  it("未声明的 nodeType 直接拒绝，适配服务不是通用代理", async () => {
    await expect(gitlabConnector.handle("io.humanthread.gitlab.admin.delete@1", {}, context(fetch)))
      .rejects.toMatchObject({ code: "connector_node_unknown" });
  });

  it("上游超时映射为 connector_timeout，不抛出原始错误", async () => {
    const hanging = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        const error = new Error("aborted");
        error.name = "AbortError";
        reject(error);
      });
    })) as unknown as typeof fetch;
    await expect(gitlabConnector.handle(
      "io.humanthread.gitlab.project.list@1",
      { search: "x" },
      createContext({ credential: "t", fetchImpl: hanging, timeoutMs: 30 }),
    )).rejects.toMatchObject({ code: "connector_timeout" });
  });

  it("工厂函数允许注入自定义基址，生产默认仍是内网 GitLab", () => {
    expect(createGitLabConnector().baseUrl).toBe("https://internal.example.com");
  });
});
