import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { afterEach, describe, expect, it } from "vitest";

import { createWebdavBackendAdapter } from "./webdav";
import { isMountError, normalizeMountSpec, type MountSpec } from "./types";

type FakeDavOptions = {
  /** 可写集合；false 时所有写方法返回 405，模拟只读根。 */
  readonly writable?: boolean;
  readonly username?: string;
  readonly password?: string;
  /** PROPFIND 返回的配额；null 表示服务器不提供配额。 */
  readonly quota?: { available: number; used: number } | null;
  readonly collections?: readonly string[];
  readonly delayMs?: number;
  readonly propfindStatus?: number;
};

type FakeDav = {
  readonly baseUrl: string;
  readonly collections: Set<string>;
  readonly files: Map<string, string>;
  readonly requests: { method: string; path: string }[];
  close(): Promise<void>;
};

const openServers: Server[] = [];

function normalizeDavPath(rawUrl: string): string {
  const path = decodeURIComponent((rawUrl.split("?")[0] ?? "/").replace(/\/+$/u, ""));
  return path === "" ? "/" : path;
}

function parentDavPath(path: string): string {
  const index = path.lastIndexOf("/");
  return index <= 0 ? "/" : path.slice(0, index);
}

async function readRequestBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks).toString("utf8");
}

async function startFakeDav(options: FakeDavOptions = {}): Promise<FakeDav> {
  const writable = options.writable ?? true;
  const collections = new Set<string>(["/", ...(options.collections ?? [])]);
  const files = new Map<string, string>();
  const requests: { method: string; path: string }[] = [];
  const expectedAuthorization = options.username === undefined
    ? null
    : `Basic ${Buffer.from(`${options.username}:${options.password ?? ""}`).toString("base64")}`;

  const server = createServer((request, response) => {
    const path = normalizeDavPath(request.url ?? "/");
    const method = request.method ?? "";
    requests.push({ method, path });
    const run = () => {
      if (response.destroyed) return;
      if (expectedAuthorization !== null && request.headers.authorization !== expectedAuthorization) {
        response.writeHead(401, { "WWW-Authenticate": "Basic realm=fake-dav" });
        response.end("unauthorized");
        return;
      }
      void handleDavRequest(request, response, method, path).catch(() => {
        if (!response.destroyed) {
          response.writeHead(500);
          response.end("fake dav failure");
        }
      });
    };
    if (options.delayMs) setTimeout(run, options.delayMs);
    else run();
  });
  openServers.push(server);

  async function handleDavRequest(
    request: IncomingMessage,
    response: ServerResponse,
    method: string,
    path: string,
  ): Promise<void> {
    if (method === "PROPFIND") {
      if (options.propfindStatus !== undefined) {
        response.writeHead(options.propfindStatus);
        response.end();
        return;
      }
      if (!collections.has(path) && !files.has(path)) {
        response.writeHead(404);
        response.end();
        return;
      }
      const quotaXml = options.quota && collections.has(path)
        ? `<d:quota-available-bytes>${options.quota.available}</d:quota-available-bytes>`
          + `<d:quota-used-bytes>${options.quota.used}</d:quota-used-bytes>`
        : "";
      response.writeHead(207, { "content-type": "application/xml; charset=utf-8" });
      response.end(
        '<?xml version="1.0" encoding="utf-8"?>'
          + '<d:multistatus xmlns:d="DAV:">'
          + "<d:response>"
          + `<d:href>${path}</d:href>`
          + "<d:propstat><d:prop>"
          + "<d:resourcetype><d:collection/></d:resourcetype>"
          + quotaXml
          + "</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>"
          + "</d:response>"
          + "</d:multistatus>",
      );
      return;
    }
    if (method === "MKCOL") {
      if (!writable) {
        response.writeHead(405);
        response.end();
        return;
      }
      if (collections.has(path) || files.has(path)) {
        response.writeHead(405);
        response.end();
        return;
      }
      if (!collections.has(parentDavPath(path))) {
        response.writeHead(409);
        response.end();
        return;
      }
      collections.add(path);
      response.writeHead(201);
      response.end();
      return;
    }
    if (method === "PUT") {
      if (!writable) {
        response.writeHead(405);
        response.end();
        return;
      }
      if (!collections.has(parentDavPath(path))) {
        response.writeHead(409);
        response.end();
        return;
      }
      files.set(path, await readRequestBody(request));
      response.writeHead(201);
      response.end();
      return;
    }
    if (method === "GET") {
      const content = files.get(path);
      if (content === undefined) {
        response.writeHead(404);
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "text/plain" });
      response.end(content);
      return;
    }
    if (method === "DELETE") {
      if (!writable) {
        response.writeHead(405);
        response.end();
        return;
      }
      if (files.delete(path) || collections.delete(path)) {
        response.writeHead(204);
        response.end();
        return;
      }
      response.writeHead(404);
      response.end();
      return;
    }
    response.writeHead(501);
    response.end();
  }

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("fake DAV server did not bind a port");
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    collections,
    files,
    requests,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

afterEach(async () => {
  await Promise.all(
    openServers.splice(0).map(async (server) => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }),
  );
});

function specFor(mountName = "main"): MountSpec {
  return normalizeMountSpec({ projectSlug: "ht-demo", mountName, backend: "webdav", writable: true });
}

function expectMountErrorSync(operation: () => unknown, code: string): void {
  let thrown: unknown;
  try {
    operation();
  } catch (error) {
    thrown = error;
  }
  expect(isMountError(thrown, code)).toBe(true);
  expect((thrown as Error).message).toMatch(/[\u4e00-\u9fff]/u);
}

function expectFailure(result: { ok: boolean }, code: string): void {
  expect(result).toMatchObject({ ok: false, code });
  const message = (result as { message?: unknown }).message;
  if (typeof message === "string") expect(message).toMatch(/[\u4e00-\u9fff]/u);
}

describe("WebDAV 挂载点适配器", () => {
  it("拒绝非法 baseUrl、内嵌凭据与缺失凭证", () => {
    expectMountErrorSync(
      () => createWebdavBackendAdapter({ baseUrl: "ftp://storage.internal", username: "gw", password: "secret" }),
      "adapter_not_configured",
    );
    expectMountErrorSync(
      () => createWebdavBackendAdapter({ baseUrl: "http://user:secret@storage.internal", username: "gw", password: "secret" }),
      "adapter_not_configured",
    );
    expectMountErrorSync(
      () => createWebdavBackendAdapter({ baseUrl: "not-a-url", username: "gw", password: "secret" }),
      "adapter_not_configured",
    );
    expectMountErrorSync(
      () => createWebdavBackendAdapter({ baseUrl: "http://storage.internal", username: "", password: "secret" }),
      "adapter_not_configured",
    );
  });

  it("prepare 用 PROPFIND 校验集合并创建缺失层级，写探针后清理", async () => {
    const dav = await startFakeDav({ username: "gateway", password: "secret" });
    const adapter = createWebdavBackendAdapter({ baseUrl: dav.baseUrl, username: "gateway", password: "secret" });
    await expect(adapter.prepare(specFor())).resolves.toEqual({
      ok: true,
      targetPath: "/projects/ht-demo/main",
    });
    expect(dav.collections.has("/projects")).toBe(true);
    expect(dav.collections.has("/projects/ht-demo")).toBe(true);
    expect(dav.collections.has("/projects/ht-demo/main")).toBe(true);
    expect([...dav.files.keys()]).toEqual([]);
    expect(dav.requests.some((request) => request.method === "DELETE")).toBe(true);
  });

  it("prepare 支持 baseUrl 带可写子集合前缀（如 /home）", async () => {
    const dav = await startFakeDav({ collections: ["/home"], username: "gateway", password: "secret" });
    const adapter = createWebdavBackendAdapter({
      baseUrl: `${dav.baseUrl}/home`,
      username: "gateway",
      password: "secret",
    });
    await expect(adapter.prepare(specFor())).resolves.toMatchObject({ ok: true });
    expect(dav.collections.has("/home/projects/ht-demo/main")).toBe(true);
  });

  it("根只读时 prepare 返回 mount_backend_read_only", async () => {
    const dav = await startFakeDav({
      writable: false,
      collections: ["/projects", "/projects/ht-demo", "/projects/ht-demo/main"],
      username: "gateway",
      password: "secret",
    });
    const adapter = createWebdavBackendAdapter({ baseUrl: dav.baseUrl, username: "gateway", password: "secret" });
    const result = await adapter.prepare(specFor());
    expectFailure(result, "mount_backend_read_only");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(/只读|不可写/u);
  });

  it("根只读且目标集合不存在时同样返回 mount_backend_read_only", async () => {
    const dav = await startFakeDav({ writable: false, username: "gateway", password: "secret" });
    const adapter = createWebdavBackendAdapter({ baseUrl: dav.baseUrl, username: "gateway", password: "secret" });
    const result = await adapter.prepare(specFor());
    expectFailure(result, "mount_backend_read_only");
  });

  it("认证失败（401）返回 mount_backend_prepare_failed 且不泄露凭据", async () => {
    const dav = await startFakeDav({ username: "gateway", password: "secret" });
    const adapter = createWebdavBackendAdapter({ baseUrl: dav.baseUrl, username: "gateway", password: "wrong" });
    const result = await adapter.prepare(specFor());
    expectFailure(result, "mount_backend_prepare_failed");
    if (!result.ok) {
      expect(result.message).toMatch(/401|认证/u);
      expect(result.message).not.toContain("wrong");
    }
  });

  it("stat 用 PROPFIND 配额换算独立容量", async () => {
    const dav = await startFakeDav({
      collections: ["/projects", "/projects/ht-demo", "/projects/ht-demo/main"],
      quota: { available: 1_024, used: 256 },
      username: "gateway",
      password: "secret",
    });
    const adapter = createWebdavBackendAdapter({ baseUrl: dav.baseUrl, username: "gateway", password: "secret" });
    await expect(adapter.stat(specFor())).resolves.toEqual({
      ok: true,
      capacity: { totalBytes: 1_280, availableBytes: 1_024, usedBytes: 256 },
    });
  });

  it("服务器不提供配额时 stat 明确失败而不是返回 0", async () => {
    const dav = await startFakeDav({
      collections: ["/projects", "/projects/ht-demo", "/projects/ht-demo/main"],
      quota: null,
      username: "gateway",
      password: "secret",
    });
    const adapter = createWebdavBackendAdapter({ baseUrl: dav.baseUrl, username: "gateway", password: "secret" });
    const result = await adapter.stat(specFor());
    expectFailure(result, "mount_backend_stat_failed");
    if (!result.ok) expect(result.message).toMatch(/配额|容量/u);
  });

  it("stat 目标集合不存在或认证失败时返回稳定错误码", async () => {
    const missing = await startFakeDav({ username: "gateway", password: "secret" });
    const missingAdapter = createWebdavBackendAdapter({ baseUrl: missing.baseUrl, username: "gateway", password: "secret" });
    expectFailure(await missingAdapter.stat(specFor()), "mount_backend_stat_failed");

    const unauthorized = await startFakeDav({ username: "gateway", password: "secret" });
    const unauthorizedAdapter = createWebdavBackendAdapter({
      baseUrl: unauthorized.baseUrl,
      username: "gateway",
      password: "wrong",
    });
    expectFailure(await unauthorizedAdapter.stat(specFor()), "mount_backend_stat_failed");

    const broken = await startFakeDav({ propfindStatus: 500, username: "gateway", password: "secret" });
    const brokenAdapter = createWebdavBackendAdapter({ baseUrl: broken.baseUrl, username: "gateway", password: "secret" });
    expectFailure(await brokenAdapter.stat(specFor()), "mount_backend_stat_failed");
  });

  it("health 用 PROPFIND 深度 0 判断可达，网络超时返回稳定错误码", async () => {
    const dav = await startFakeDav({
      collections: ["/projects", "/projects/ht-demo", "/projects/ht-demo/main"],
      username: "gateway",
      password: "secret",
    });
    const adapter = createWebdavBackendAdapter({ baseUrl: dav.baseUrl, username: "gateway", password: "secret" });
    await expect(adapter.health(specFor())).resolves.toEqual({ ok: true, reachable: true });
    await expect(adapter.health(specFor("missing"))).resolves.toEqual({ ok: true, reachable: false });

    const unauthorized = createWebdavBackendAdapter({ baseUrl: dav.baseUrl, username: "gateway", password: "wrong" });
    await expect(unauthorized.health(specFor())).resolves.toEqual({ ok: true, reachable: false });

    const slow = await startFakeDav({
      collections: ["/projects", "/projects/ht-demo", "/projects/ht-demo/main"],
      delayMs: 400,
      username: "gateway",
      password: "secret",
    });
    const slowAdapter = createWebdavBackendAdapter({
      baseUrl: slow.baseUrl,
      username: "gateway",
      password: "secret",
      timeoutMs: 40,
    });
    const result = await slowAdapter.health(specFor());
    expectFailure(result, "mount_backend_health_failed");
    if (!result.ok) expect(result.message).toMatch(/超时|timeout/iu);
  });

  it("prepare 超时返回稳定错误码而不是抛裸错", async () => {
    const slow = await startFakeDav({ delayMs: 400, username: "gateway", password: "secret" });
    const adapter = createWebdavBackendAdapter({
      baseUrl: slow.baseUrl,
      username: "gateway",
      password: "secret",
      timeoutMs: 40,
    });
    const result = await adapter.prepare(specFor());
    expectFailure(result, "mount_backend_prepare_failed");
    if (!result.ok) expect(result.message).toMatch(/超时|timeout/iu);
  });

  it("cleanup 只释放本地资源，不删除远端数据", async () => {
    const dav = await startFakeDav({
      collections: ["/projects", "/projects/ht-demo", "/projects/ht-demo/main"],
      username: "gateway",
      password: "secret",
    });
    dav.files.set("/projects/ht-demo/main/data.txt", "keep-me");
    const adapter = createWebdavBackendAdapter({ baseUrl: dav.baseUrl, username: "gateway", password: "secret" });
    await expect(adapter.cleanup(specFor())).resolves.toEqual({ ok: true });
    expect(dav.files.get("/projects/ht-demo/main/data.txt")).toBe("keep-me");
    expect(dav.requests.some((request) => request.method === "DELETE")).toBe(false);
  });

  it("目标路径穿越在全部操作上以 mount_path_escape 拒绝", async () => {
    const dav = await startFakeDav({ username: "gateway", password: "secret" });
    const adapter = createWebdavBackendAdapter({ baseUrl: dav.baseUrl, username: "gateway", password: "secret" });
    const escaped = { ...specFor(), targetPath: "/projects/../etc" } satisfies MountSpec;
    expectFailure(await adapter.prepare(escaped), "mount_path_escape");
    expectFailure(await adapter.stat(escaped), "mount_path_escape");
    expectFailure(await adapter.health(escaped), "mount_path_escape");
    expectFailure(await adapter.cleanup(escaped), "mount_path_escape");
  });
});
