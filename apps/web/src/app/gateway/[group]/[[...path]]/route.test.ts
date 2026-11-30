import { describe, expect, it, vi } from "vitest";

import {
  createGatewayProxyRoute,
  type GatewayProxyRouteDependencies,
  type GatewayProxyTarget,
} from "./route";
import type { ProxyTicketClaims } from "@/lib/local-gateway/proxy-auth";

const GROUP = "a".repeat(32);
const NOW = new Date("2026-11-02T11:00:00.000Z");
const TARGET: GatewayProxyTarget = {
  companyId: "company-1",
  gatewayGroupId: GROUP,
  nodeId: "b".repeat(32),
  endpoint: "https://gateway.internal.example",
};

function claims(overrides: Partial<ProxyTicketClaims> = {}): ProxyTicketClaims {
  return {
    version: 1,
    jti: "ticket-0123456789abcdef",
    audience: "gateway",
    userId: "user-1",
    companyId: TARGET.companyId,
    haGroupId: GROUP,
    nodeId: TARGET.nodeId,
    purpose: "html",
    path: "/workers?tab=1",
    issuedAt: "2026-11-02T10:59:30.000Z",
    expiresAt: "2026-11-02T11:00:30.000Z",
    ...overrides,
  };
}

function harness(overrides: Partial<GatewayProxyRouteDependencies> = {}) {
  const forward = vi.fn<(input: Parameters<GatewayProxyRouteDependencies["forward"]>[0]) => Promise<Response>>(
    async () => new Response("<html>workers</html>", {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "set-cookie": "gateway_session=secret; HttpOnly",
      },
    }),
  );
  const issueTicket = vi.fn<GatewayProxyRouteDependencies["issueTicket"]>(
    (input) => ({ ticket: "htlt.attested.ticket", claims: claims({ purpose: input.purpose, path: input.path }) }),
  );
  const dependencies: GatewayProxyRouteDependencies = {
    resolveActor: async () => ({ userId: "user-1" }),
    resolveTarget: async () => TARGET,
    issueTicket,
    probeDirect: async () => true,
    forward,
    consumeTicket: () => true,
    now: () => NOW,
    ...overrides,
  };
  const route = createGatewayProxyRoute(dependencies);
  return { route, forward, issueTicket, dependencies };
}

function request(
  method = "GET",
  path = "/gateway/" + GROUP + "/workers?tab=1",
  headers: Record<string, string> = {},
): Request {
  return new Request(`http://platform.local${path}`, {
    method,
    ...(method === "GET" || method === "HEAD" ? {} : { body: "payload" }),
    headers,
  });
}

function context(path: string[] = ["workers"]) {
  return { params: Promise.resolve({ group: GROUP, path }) };
}

describe("/gateway/[group]/[[...path]] proxy route", () => {
  it("rejects an unauthenticated actor and an unknown target", async () => {
    const anonymous = harness({ resolveActor: async () => null });
    const unauthorized = await anonymous.route.GET(request(), context());
    expect(unauthorized.status).toBe(401);
    expect(await unauthorized.json()).toMatchObject({ errorCode: "unauthorized" });

    const missing = harness({ resolveTarget: async () => null });
    const notFound = await missing.route.GET(request(), context());
    expect(notFound.status).toBe(404);
    expect(await notFound.json()).toMatchObject({ errorCode: "gateway_proxy_target_unavailable" });
    expect(missing.forward).not.toHaveBeenCalled();
  });

  it("rejects traversal paths before issuing a ticket", async () => {
    const { route } = harness();
    const response = await route.GET(request(), context(["..", "admin"]));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ errorCode: "proxy_path_invalid" });
  });

  it("probes the direct route first and proxies the same read model when the probe fails", async () => {
    const direct = harness({ probeDirect: async () => true });
    const directResponse = await direct.route.GET(request(), context());
    expect(directResponse.status).toBe(200);
    const directBody = await directResponse.text();
    expect(directBody).toContain("<html>workers</html>");
    expect(directResponse.headers.get("x-humanthread-proxy-route")).toBe("direct");
    expect(directResponse.headers.get("x-humanthread-direct-probe")).toBe("available");
    expect(directResponse.headers.get("cache-control")).toBe("no-store");
    expect(directResponse.headers.get("set-cookie")).toBeNull();
    expect(direct.forward).toHaveBeenCalledTimes(1);
    expect(direct.forward.mock.calls[0]![0]).toMatchObject({
      endpoint: TARGET.endpoint,
      purpose: "html",
      method: "GET",
      path: "/workers?tab=1",
    });
    expect(direct.forward.mock.calls[0]![0]!.ticket).toBe("htlt.attested.ticket");

    const proxied = harness({ probeDirect: async () => false });
    const proxiedResponse = await proxied.route.GET(request(), context());
    expect(proxiedResponse.status).toBe(200);
    expect(proxiedResponse.headers.get("x-humanthread-proxy-route")).toBe("proxied");
    expect(proxiedResponse.headers.get("x-humanthread-direct-probe")).toBe("unavailable");
    expect(await proxiedResponse.text()).toBe(directBody);

    // Direct and proxied responses must expose the same status, content type
    // and body; only transport headers differ.
    expect(proxiedResponse.headers.get("content-type")).toBe(directResponse.headers.get("content-type"));
    expect(proxiedResponse.headers.get("set-cookie")).toBeNull();
  });

  it("falls back to the proxy when the direct probe throws", async () => {
    const { route, forward } = harness({ probeDirect: async () => { throw new Error("unreachable"); } });
    const response = await route.GET(request(), context());
    expect(response.status).toBe(200);
    expect(forward).toHaveBeenCalledTimes(1);
  });

  it("issues purpose-scoped tickets for uploads and refuses unsupported methods", async () => {
    const { route, issueTicket, forward } = harness();
    const upload = await route.POST(request("POST", undefined, { "content-type": "application/octet-stream" }), context());
    expect(upload.status).toBe(200);
    expect(issueTicket).toHaveBeenCalledWith(expect.objectContaining({ purpose: "upload", path: "/workers?tab=1" }));
    expect(forward.mock.calls[0]![0]).toMatchObject({ method: "POST", purpose: "upload" });

    const unsupported = await route.GET(request("OPTIONS" as never), context());
    expect([400, 405]).toContain(unsupported.status);
  });

  it("rejects scope, path and stale ticket decisions with stable states", async () => {
    const scope = harness({
      issueTicket: () => ({ ticket: "htlt.attested.ticket", claims: claims({ companyId: "company-2" }) }),
    });
    const scopeResponse = await scope.route.GET(request(), context());
    expect(scopeResponse.status).toBe(403);
    expect(await scopeResponse.json()).toMatchObject({ errorCode: "proxy_scope_mismatch" });

    const wrongPath = harness({
      issueTicket: () => ({ ticket: "htlt.attested.ticket", claims: claims({ path: "/admin/db" }) }),
    });
    expect((await wrongPath.route.GET(request(), context())).status).toBe(403);

    const stale = harness({ consumeTicket: () => false });
    const staleResponse = await stale.route.GET(request(), context());
    expect(staleResponse.status).toBe(409);
    expect(await staleResponse.json()).toMatchObject({ errorCode: "proxy_ticket_replayed" });
    expect(stale.forward).not.toHaveBeenCalled();
  });

  it("stores a gateway outage as unavailable instead of faking a page", async () => {
    const { route } = harness({
      forward: async () => {
        throw Object.assign(new Error("fetch failed"), { code: "proxy_upstream_unavailable" });
      },
    });
    const response = await route.GET(request(), context());
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ errorCode: "proxy_upstream_unavailable" });
    expect(response.headers.get("x-humanthread-proxy-route")).toBe("unavailable");
  });

  it("answers websocket upgrades with an explicit pending state", async () => {
    const { route, forward } = harness();
    const response = await route.GET(request("GET", undefined, { upgrade: "websocket" }), context());
    expect(response.status).toBe(501);
    expect(response.headers.get("x-humanthread-proxy-status"))
      .toBe("pending:platform_websocket_proxy_not_verified");
    expect(await response.json()).toMatchObject({ errorCode: "proxy_websocket_requires_relay" });
    expect(forward).not.toHaveBeenCalled();
  });
});
