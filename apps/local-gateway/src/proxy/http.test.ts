import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import { generateKeyPairSync } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  attestProxyTicket,
  issueProxyTicket,
  type ProxyPurpose,
} from "./ticket";
import {
  handleGatewayProxyHttpRequest,
  handleGatewayProxyUpgrade,
  type GatewayProxyHttpDependencies,
} from "./http";
import type { LaunchTicketStore } from "../settings/launch-ticket";

const NOW = new Date("2026-11-02T09:00:00.000Z");
const COMPANY = "company-1";
const GROUP = "a".repeat(32);
const NODE = "b".repeat(32);
const USER = "user-1";

interface Harness {
  baseUrl: string;
  deps: GatewayProxyHttpDependencies;
  upstreamRequests: Array<{ method: string; url: string; headers: Record<string, string | string[]>; body: Buffer }>;
  makeTicket(input: {
    purpose: ProxyPurpose;
    path: string;
    expiresAt?: string;
    companyId?: string;
    userId?: string;
  }): string;
  close(): Promise<void>;
}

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

function memoryStore(): LaunchTicketStore {
  const consumed = new Set<string>();
  return {
    consume(jti: string) {
      if (consumed.has(jti)) return false;
      consumed.add(jti);
      return true;
    },
  };
}

async function harness(options: {
  sessionStore?: GatewayProxyHttpDependencies["sessionStore"];
  maxUploadBytes?: number;
} = {}): Promise<Harness> {
  const upstreamRequests: Harness["upstreamRequests"] = [];
  const upstreamUrl = await listen((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks);
      upstreamRequests.push({
        method: request.method ?? "GET",
        url: request.url ?? "/",
        headers: { ...request.headers },
        body,
      });
      response.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "set-cookie": "management=upstream-secret; HttpOnly",
      });
      response.end(`<html>${body.byteLength}</html>`);
    });
  });

  const platformKeys = generateKeyPairSync("ed25519");
  const gatewayKeys = generateKeyPairSync("ed25519");
  const deps: GatewayProxyHttpDependencies = {
    scope: { companyId: COMPANY, haGroupId: GROUP, nodeId: NODE },
    resolvePlatformPublicKey: async () => platformKeys.publicKey,
    gatewayPublicKey: gatewayKeys.publicKey,
    gatewayPrivateKey: gatewayKeys.privateKey,
    ticketStore: memoryStore(),
    upstream: {
      baseUrl: upstreamUrl,
      ...(options.maxUploadBytes === undefined ? {} : { maxUploadBytes: options.maxUploadBytes }),
    },
    ...(options.sessionStore === undefined ? {} : { sessionStore: options.sessionStore }),
    now: () => NOW,
  };

  const server = createServer((request, response) => {
    void handleGatewayProxyHttpRequest(request, response, deps).catch(() => {
      if (!response.headersSent) {
        response.writeHead(500, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: false, errorCode: "proxy_internal_error" }));
      } else {
        response.destroy();
      }
    });
  });
  server.on("upgrade", (request, socket, head) => {
    void handleGatewayProxyUpgrade(request, socket, head, deps);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    deps,
    upstreamRequests,
    makeTicket(input) {
      const { grant } = issueProxyTicket({
        userId: input.userId ?? USER,
        companyId: input.companyId ?? COMPANY,
        haGroupId: GROUP,
        nodeId: NODE,
        purpose: input.purpose,
        path: input.path,
        issuedAt: new Date(NOW.getTime() - 30_000).toISOString(),
        expiresAt: input.expiresAt ?? new Date(NOW.getTime() + 30_000).toISOString(),
      }, platformKeys.privateKey);
      return attestProxyTicket(grant, gatewayKeys.privateKey);
    },
    close: async () => undefined,
  };
}

describe("gateway /gateway/* proxy entry", () => {
  it("exposes a public readiness probe without returning credentials", async () => {
    const value = await harness();
    const response = await fetch(`${value.baseUrl}/gateway/health`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, service: "humanthread-gateway-proxy" });
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("requires a proxy ticket for every proxied request", async () => {
    const value = await harness();
    const response = await fetch(`${value.baseUrl}/gateway/html/workers`);
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ errorCode: "proxy_ticket_missing" });
    expect(value.upstreamRequests).toHaveLength(0);
  });

  it("proxies an authorized HTML request and strips ticket and set-cookie", async () => {
    const value = await harness();
    const ticket = value.makeTicket({ purpose: "html", path: "/workers?tab=1" });
    const response = await fetch(`${value.baseUrl}/gateway/html/workers?tab=1`, {
      headers: { "x-ht-proxy-ticket": ticket, accept: "text/html" },
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("<html>");
    expect(value.upstreamRequests).toHaveLength(1);
    expect(value.upstreamRequests[0]).toMatchObject({ method: "GET", url: "/workers?tab=1" });
    expect(value.upstreamRequests[0]!.headers["x-ht-proxy-ticket"]).toBeUndefined();
    expect(value.upstreamRequests[0]!.headers["x-humanthread-gateway-proxy"]).toBe("html");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("rejects a mismatched method and path without consuming the ticket", async () => {
    const value = await harness();
    const ticket = value.makeTicket({ purpose: "html", path: "/workers" });
    const wrongMethod = await fetch(`${value.baseUrl}/gateway/html/workers`, {
      method: "POST",
      headers: { "x-ht-proxy-ticket": ticket },
      body: "x",
    });
    expect(wrongMethod.status).toBe(403);
    expect(await wrongMethod.json()).toMatchObject({ errorCode: "launch_ticket_method_not_allowed" });

    const wrongPath = await fetch(`${value.baseUrl}/gateway/html/admin`, {
      headers: { "x-ht-proxy-ticket": ticket },
    });
    expect(wrongPath.status).toBe(403);
    expect(await wrongPath.json()).toMatchObject({ errorCode: "launch_ticket_scope_mismatch" });
    expect(value.upstreamRequests).toHaveLength(0);

    const valid = await fetch(`${value.baseUrl}/gateway/html/workers`, {
      headers: { "x-ht-proxy-ticket": ticket },
    });
    expect(valid.status).toBe(200);
    expect(value.upstreamRequests).toHaveLength(1);
  });

  it("rejects expired, cross-tenant and replayed tickets", async () => {
    const value = await harness();
    const expired = value.makeTicket({
      purpose: "html",
      path: "/workers",
      expiresAt: new Date(NOW.getTime() - 1_000).toISOString(),
    });
    expect((await fetch(`${value.baseUrl}/gateway/html/workers`, {
      headers: { "x-ht-proxy-ticket": expired },
    })).status).toBe(401);

    const crossTenant = value.makeTicket({
      purpose: "html",
      path: "/workers",
      companyId: "company-2",
    });
    expect((await fetch(`${value.baseUrl}/gateway/html/workers`, {
      headers: { "x-ht-proxy-ticket": crossTenant },
    })).status).toBe(403);

    const valid = { ticket: value.makeTicket({ purpose: "html", path: "/workers" }) };
    expect((await fetch(`${value.baseUrl}/gateway/html/workers`, {
      headers: { "x-ht-proxy-ticket": valid.ticket },
    })).status).toBe(200);
    const replay = await fetch(`${value.baseUrl}/gateway/html/workers`, {
      headers: { "x-ht-proxy-ticket": valid.ticket },
    });
    expect(replay.status).toBe(409);
    expect(await replay.json()).toMatchObject({ errorCode: "launch_ticket_consumed" });
  });

  it("mints a short-lived gateway management session for admin pages without exposing it", async () => {
    const create = vi.fn(() => "session-token-value");
    const value = await harness({ sessionStore: { create } });
    const ticket = value.makeTicket({ purpose: "admin", path: "/management/settings" });
    const response = await fetch(`${value.baseUrl}/gateway/admin/management/settings`, {
      headers: { "x-ht-proxy-ticket": ticket },
    });
    expect(response.status).toBe(200);
    expect(create).toHaveBeenCalledTimes(1);
    expect(value.upstreamRequests[0]!.headers.cookie).toBe(
      "humanthread_gateway_admin_session=session-token-value",
    );
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("streams an upload and enforces the configured size limit", async () => {
    const value = await harness({ maxUploadBytes: 2_048 });
    const payload = Buffer.alloc(1_024, 7);
    const ticket = value.makeTicket({ purpose: "upload", path: "/management/credentials/upload" });
    const response = await fetch(`${value.baseUrl}/gateway/upload/management/credentials/upload`, {
      method: "POST",
      headers: {
        "x-ht-proxy-ticket": ticket,
        "content-type": "application/octet-stream",
      },
      body: payload,
    });
    expect(response.status).toBe(200);
    expect(value.upstreamRequests[0]!.body.byteLength).toBe(payload.byteLength);

    const tooLarge = value.makeTicket({ purpose: "upload", path: "/management/credentials/upload" });
    const rejected = await fetch(`${value.baseUrl}/gateway/upload/management/credentials/upload`, {
      method: "POST",
      headers: { "x-ht-proxy-ticket": tooLarge },
      body: Buffer.alloc(4_096, 1),
    });
    expect(rejected.status).toBe(413);
    expect(await rejected.json()).toMatchObject({ errorCode: "proxy_upload_too_large" });
  });

  it("rejects unsafe proxy paths before touching the upstream", async () => {
    const value = await harness();
    const response = await fetch(`${value.baseUrl}/gateway/html/%2e%2e%2fadmin`);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ errorCode: "proxy_path_invalid" });
    expect(value.upstreamRequests).toHaveLength(0);
  });

  it("answers a websocket upgrade with an explicit pending state instead of faking success", async () => {
    const value = await harness();
    const response = await rawUpgrade(value.baseUrl, "/gateway/ws");
    expect(response).toContain(" 501 ");
    expect(response.toLowerCase()).toContain("pending:platform_websocket_proxy_not_verified");
    expect(response).not.toContain("101 Switching Protocols");
  });
});

function rawUpgrade(baseUrl: string, path: string): Promise<string> {
  const url = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const socket: Socket = connect(Number(url.port), url.hostname, () => {
      socket.write([
        `GET ${path} HTTP/1.1`,
        `Host: ${url.host}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version: 13",
        "",
        "",
      ].join("\r\n"));
    });
    let data = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      data += chunk;
      if (data.includes("\r\n\r\n")) {
        socket.destroy();
        resolve(data);
      }
    });
    socket.on("error", reject);
    socket.on("close", () => resolve(data));
  });
}
