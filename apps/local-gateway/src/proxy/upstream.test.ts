import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import {
  ProxyUpstreamError,
  proxyUpstreamRequest,
} from "./upstream";

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.close(() => resolve());
  })));
});

async function listen(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

async function readAll(stream: ReadableStream<Uint8Array> | null): Promise<Buffer> {
  if (!stream) return Buffer.alloc(0);
  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

describe("gateway proxy upstream", () => {
  it("streams an upload and keeps ticket, cookie and authorization out of the forwarded request", async () => {
    let received = Buffer.alloc(0);
    let observed: Record<string, string | string[] | undefined> = {};
    const baseUrl = await listen((request, response) => {
      observed = { ...request.headers };
      request.on("data", (chunk: Buffer) => {
        received = Buffer.concat([received, chunk]);
      });
      request.on("end", () => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ bytes: received.byteLength }));
      });
    });

    const bodyBytes = Buffer.from("x".repeat(128 * 1024));
    const response = await proxyUpstreamRequest({
      request: new Request("http://platform.local/upload", {
        method: "POST",
        headers: {
          "content-type": "application/octet-stream",
          cookie: "humanthread_session=secret",
          authorization: "Bearer secret",
          "x-ht-proxy-ticket": "htlt.secret",
        },
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(bodyBytes.subarray(0, 64 * 1024));
            controller.enqueue(bodyBytes.subarray(64 * 1024));
            controller.close();
          },
        }),
        duplex: "half",
      } as unknown as RequestInit),
      path: "/management/settings",
      extraHeaders: { "x-humanthread-gateway-scope": "internal" },
    }, { baseUrl });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ bytes: bodyBytes.byteLength });
    expect(received.byteLength).toBe(bodyBytes.byteLength);
    expect(observed.cookie).toBeUndefined();
    expect(observed.authorization).toBeUndefined();
    expect(observed["x-ht-proxy-ticket"]).toBeUndefined();
    expect(observed["x-humanthread-gateway-scope"]).toBe("internal");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("rejects an oversized upload before forwarding it", async () => {
    const baseUrl = await listen((_request, response) => {
      response.writeHead(200);
      response.end("unexpected");
    });

    await expect(proxyUpstreamRequest({
      request: new Request("http://platform.local/upload", {
        method: "POST",
        headers: { "content-length": String(2 * 1024 * 1024) },
        body: "payload",
      }),
      path: "/upload",
    }, { baseUrl, maxUploadBytes: 1024 * 1024 })).rejects.toMatchObject({
      code: "proxy_upload_too_large",
      status: 413,
    });
  });

  it("aborts a chunked upload that crosses the limit", async () => {
    const baseUrl = await listen((_request, response) => {
      response.writeHead(200);
      response.end("unexpected");
    });

    await expect(proxyUpstreamRequest({
      request: new Request("http://platform.local/upload", {
        method: "POST",
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(800));
            controller.enqueue(new Uint8Array(800));
            controller.close();
          },
        }),
        duplex: "half",
      } as unknown as RequestInit),
      path: "/upload",
    }, { baseUrl, maxUploadBytes: 1_000 })).rejects.toMatchObject({
      code: "proxy_upload_too_large",
    });
  });

  it("streams a large download chunk by chunk instead of buffering it whole", async () => {
    let releaseSecond: (() => void) | null = null;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const baseUrl = await listen((_request, response) => {
      response.writeHead(200, { "content-type": "application/octet-stream" });
      response.write(Buffer.alloc(32 * 1024, 1));
      void secondGate.then(() => {
        response.write(Buffer.alloc(32 * 1024, 2));
        response.end();
      });
    });

    const response = await proxyUpstreamRequest({
      request: new Request("http://platform.local/download"),
      path: "/download",
    }, { baseUrl, maxDownloadBytes: 1024 * 1024 });

    const reader = response.body!.getReader();
    const first = await reader.read();
    // The first read must resolve while the upstream still holds the second
    // chunk; that is the proof of streaming. Chunk boundaries are transport
    // details, so only the total is asserted exactly.
    releaseSecond!();
    expect(first.done).toBe(false);
    const firstBytes = Buffer.from(first.value!).byteLength;
    expect(firstBytes).toBeGreaterThan(0);
    expect(firstBytes).toBeLessThanOrEqual(32 * 1024);
    let total = firstBytes;
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      total += Buffer.from(next.value).byteLength;
    }
    expect(total).toBe(64 * 1024);
  });

  it("rejects a download that exceeds the configured limit", async () => {
    const baseUrl = await listen((_request, response) => {
      response.writeHead(200, { "content-length": String(2 * 1024) });
      response.end(Buffer.alloc(2 * 1024));
    });

    const response = await proxyUpstreamRequest({
      request: new Request("http://platform.local/download"),
      path: "/download",
    }, { baseUrl, maxDownloadBytes: 1024 });
    expect(response.status).toBe(502);
    expect(await response.text()).toContain("proxy_download_too_large");
  });

  it("aborts a chunked download that crosses the limit", async () => {
    const baseUrl = await listen((_request, response) => {
      response.writeHead(200, { "content-type": "application/octet-stream" });
      response.write(Buffer.alloc(600, 1));
      response.write(Buffer.alloc(600, 2));
      response.end();
    });

    const response = await proxyUpstreamRequest({
      request: new Request("http://platform.local/download"),
      path: "/download",
    }, { baseUrl, maxDownloadBytes: 1_000 });
    expect(response.status).toBe(200);
    await expect(readAll(response.body)).rejects.toMatchObject({
      code: "proxy_download_too_large",
    });
  });

  it("strips upstream set-cookie and never reflects a ticket in a redirect", async () => {
    const baseUrl = await listen((_request, response) => {
      response.writeHead(302, {
        "set-cookie": "management=secret; HttpOnly",
        location: "http://gateway.local/login?ticket=htlt.secret",
      });
      response.end();
    });

    const response = await proxyUpstreamRequest({
      request: new Request("http://platform.local/page"),
      path: "/page",
    }, { baseUrl, maxDownloadBytes: 1024 });

    expect(response.status).toBe(302);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("maps an unreachable gateway and unsafe paths to stable errors", async () => {
    await expect(proxyUpstreamRequest({
      request: new Request("http://platform.local/page"),
      path: "/page",
    }, { baseUrl: "http://127.0.0.1:1" })).rejects.toMatchObject({
      code: "proxy_upstream_unavailable",
      status: 503,
    });
    await expect(proxyUpstreamRequest({
      request: new Request("http://platform.local/page"),
      path: "/../admin",
    }, { baseUrl: "http://127.0.0.1:1" })).rejects.toMatchObject({
      code: "proxy_path_invalid",
    });
    expect(new ProxyUpstreamError("proxy_path_invalid", "bad", 400).status).toBe(400);
  });
});
