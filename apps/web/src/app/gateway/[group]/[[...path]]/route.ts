import { randomBytes } from "node:crypto";

import { gatewayCompanyDigest, prisma, readGatewayManagementLaunchTarget } from "@humanthread/db";

import {
  authorizeProxyRequest,
  isSafeProxyPath,
  proxyPurposeForMethod,
  type PlatformProxySession,
  type ProxyPurpose,
  type ProxyTicketClaims,
} from "@/lib/local-gateway/proxy-auth";
import { issueGatewayProxyGrant } from "@/lib/local-gateway/launch-grant";
import { resolveGatewayLaunchSigningKey } from "@/lib/local-gateway/launch-signing-key";
import { enqueueTunnelRequest, waitForTunnelResponse } from "@/lib/local-gateway/tunnel";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const GROUP_PATTERN = /^[a-f0-9]{32}$/u;
const TICKET_HEADER = "x-ht-proxy-ticket";
const PROBE_TIMEOUT_MS = 800;
const FORWARD_TIMEOUT_MS = 30_000;
const NO_STORE = "no-store";

export interface GatewayProxyTarget {
  companyId: string;
  gatewayGroupId: string;
  nodeId: string;
  endpoint: string;
}

export interface GatewayProxyRouteDependencies {
  resolveActor(request: Request): Promise<{ userId: string } | null>;
  resolveTarget(input: { userId: string; gatewayGroupId: string; now: Date }): Promise<GatewayProxyTarget | null>;
  issueTicket(input: {
    userId: string;
    companyId: string;
    haGroupId: string;
    nodeId: string;
    purpose: ProxyPurpose;
    path: string;
    issuedAt: string;
    expiresAt: string;
    jti: string;
  }): { ticket: string; claims: ProxyTicketClaims };
  probeDirect(input: { endpoint: string; signal: AbortSignal }): Promise<boolean>;
  forward(input: {
    endpoint: string;
    purpose: ProxyPurpose;
    method: string;
    path: string;
    ticket: string;
    request: Request;
    signal: AbortSignal;
  }): Promise<Response>;
  consumeTicket(jti: string): boolean;
  forwardViaTunnel?(input: {
    gatewayId: string;
    method: string;
    path: string;
    headers: Headers;
    body: Uint8Array | null;
  }): Promise<Response | null>;
  now(): Date;
}

export interface GatewayProxyRouteHandlers {
  GET(request: Request, context: { params: Promise<{ group: string; path?: string[] }> }): Promise<Response>;
  HEAD(request: Request, context: { params: Promise<{ group: string; path?: string[] }> }): Promise<Response>;
  POST(request: Request, context: { params: Promise<{ group: string; path?: string[] }> }): Promise<Response>;
  PUT(request: Request, context: { params: Promise<{ group: string; path?: string[] }> }): Promise<Response>;
  PATCH(request: Request, context: { params: Promise<{ group: string; path?: string[] }> }): Promise<Response>;
  DELETE(request: Request, context: { params: Promise<{ group: string; path?: string[] }> }): Promise<Response>;
}

/**
 * Platform fallback for a company gateway page. Direct browser access keeps
 * using the existing launch entry; this route is the reviewed fallback when the
 * member cannot reach the gateway origin. Both paths consume the same
 * single-use, purpose/path-scoped launch ticket.
 */
async function rewriteGatewayHtml(response: Response, group: string, purpose: string): Promise<Response> {
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("text/html")) return response;
  const html = await response.text();
  const prefix = `/gateway/${group}`;
  const shim = `<script>(function(){const p=${JSON.stringify(prefix)};const f=window.fetch;window.fetch=function(i,o){if(typeof i==="string"&&i.startsWith("/"))i=p+i;return f.call(this,i,o)};function fix(){document.querySelectorAll('a[href^="/"],link[href^="/"],script[src^="/"],img[src^="/"],form[action^="/"]').forEach(function(e){for(const a of ["href","src","action"]){const v=e.getAttribute(a);if(v&&v.startsWith("/")&&!v.startsWith(p))e.setAttribute(a,p+v)}})}if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",fix);else fix()})();</script>`;
  const body = html.includes("</head>")
    ? html.replace("</head>", `${shim}</head>`)
    : html.includes("</body>") ? html.replace("</body>", `${shim}</body>`) : `${html}${shim}`;
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.set("cache-control", NO_STORE);
  return new Response(body, { status: response.status, headers });
}

export function createGatewayProxyRoute(
  dependencies: GatewayProxyRouteDependencies,
): GatewayProxyRouteHandlers {
  async function handle(
    request: Request,
    context: { params: Promise<{ group: string; path?: string[] }> },
  ): Promise<Response> {
    const { group, path: segments } = await context.params;
    if (!GROUP_PATTERN.test(group)) {
      return failure(404, "gateway_proxy_target_unavailable");
    }
    const url = new URL(request.url);
    const path = `/${(segments ?? []).join("/")}${url.search}`;
    if (!isSafeProxyPath(path)) {
      return failure(400, "proxy_path_invalid");
    }
    if ((request.headers.get("upgrade") ?? "").toLowerCase() === "websocket") {
      // A Next.js route handler cannot upgrade the socket. Pretending a 200
      // would leave the terminal window blank, so the pending state is explicit.
      return new Response(JSON.stringify({
        ok: false,
        errorCode: "proxy_websocket_requires_relay",
        status: "pending:platform_websocket_proxy_not_verified",
      }), {
        status: 501,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": NO_STORE,
          "x-humanthread-proxy-status": "pending:platform_websocket_proxy_not_verified",
        },
      });
    }

    const now = dependencies.now();
    let actor: { userId: string } | null;
    try {
      actor = await dependencies.resolveActor(request);
    } catch {
      actor = null;
    }
    if (!actor) return failure(401, "unauthorized");

    let target: GatewayProxyTarget | null;
    try {
      target = await dependencies.resolveTarget({ userId: actor.userId, gatewayGroupId: group, now });
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
      if (code === "authorization_denied") return failure(403, "authorization_denied");
      return failure(503, "gateway_proxy_target_unavailable");
    }
    if (!target) return failure(404, "gateway_proxy_target_unavailable");

    const purpose = proxyPurposeForMethod(request.method);
    if (!purpose) return failure(405, "proxy_method_not_allowed");

    const issuedAt = now.toISOString();
    const expiresAt = new Date(now.getTime() + 60_000).toISOString();
    let issued: { ticket: string; claims: ProxyTicketClaims };
    try {
      issued = dependencies.issueTicket({
        userId: actor.userId,
        companyId: target.companyId,
        haGroupId: target.gatewayGroupId,
        nodeId: target.nodeId,
        purpose,
        path,
        issuedAt,
        expiresAt,
        jti: randomBytes(24).toString("base64url"),
      });
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
      if (code === "proxy_scope_mismatch" || code === "proxy_path_invalid") {
        return failure(403, code);
      }
      return failure(503, "gateway_proxy_ticket_unavailable");
    }

    const probeController = new AbortController();
    const probeTimer = setTimeout(() => probeController.abort(), PROBE_TIMEOUT_MS);
    let directAvailable = false;
    try {
      directAvailable = await dependencies.probeDirect({
        endpoint: target.endpoint,
        signal: probeController.signal,
      });
    } catch {
      directAvailable = false;
    } finally {
      clearTimeout(probeTimer);
    }

    const platformSession: PlatformProxySession = {
      userId: actor.userId,
      companyId: target.companyId,
    };
    const decision = authorizeProxyRequest({
      platformSession,
      ticket: issued.claims,
      companyId: target.companyId,
      haGroupId: target.gatewayGroupId,
      method: request.method,
      path,
      purpose,
      directAvailable,
      now,
      consume: dependencies.consumeTicket,
    });
    if (!decision.allowed) {
      return failure(decision.status === "stale_ticket" ? 409 : 403, decision.code ?? "proxy_denied");
    }

    const forwardController = new AbortController();
    const forwardTimer = setTimeout(() => forwardController.abort(), FORWARD_TIMEOUT_MS);
    let upstream: Response;
    try {
      upstream = await dependencies.forward({
        endpoint: target.endpoint,
        purpose,
        method: request.method,
        path,
        ticket: decision.allowed ? issued.ticket : "",
        request,
        signal: forwardController.signal,
      });
    } catch (error) {
      const aborted = forwardController.signal.aborted
        || (error instanceof Error && error.name === "AbortError");
      if (!aborted && dependencies.forwardViaTunnel) {
        try {
          const tunnelBody = request.body ? new Uint8Array(await request.clone().arrayBuffer()) : null;
          const tunnelHeaders = new Headers(request.headers);
          if (decision.allowed) tunnelHeaders.set(TICKET_HEADER, issued.ticket);
          const tunnelResponse = await dependencies.forwardViaTunnel({
            gatewayId: target.nodeId,
            method: request.method,
            path: `/gateway/${purpose}${path}`,
            headers: tunnelHeaders,
            body: tunnelBody,
          });
          if (tunnelResponse) return rewriteGatewayHtml(tunnelResponse, group, purpose);
        } catch {
          // Fall through to the explicit unavailable response.
        }
      }
      const code = error && typeof error === "object" && "code" in error
        ? String(error.code)
        : "";
      const errorCode = aborted
        ? "gateway_proxy_timeout"
        : code.startsWith("proxy_") ? code : "gateway_proxy_unavailable";
      return failure(aborted ? 504 : 503, errorCode);
    } finally {
      clearTimeout(forwardTimer);
    }

    const headers = new Headers();
    for (const name of [
      "content-type",
      "content-length",
      "content-disposition",
      "content-range",
      "accept-ranges",
      "etag",
      "last-modified",
    ]) {
      const value = upstream.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    headers.set("cache-control", NO_STORE);
    headers.set("vary", "Cookie");
    headers.set("x-humanthread-proxy-route", decision.status);
    headers.set("x-humanthread-direct-probe", directAvailable ? "available" : "unavailable");
    headers.delete("set-cookie");
    headers.delete("location");
    return rewriteGatewayHtml(new Response(request.method === "HEAD" ? null : upstream.body, {
      status: upstream.status,
      headers,
    }), group, purpose);
  }

  return {
    GET: handle,
    HEAD: handle,
    POST: handle,
    PUT: handle,
    PATCH: handle,
    DELETE: handle,
  };
}

function failure(
  status: number,
  errorCode: string,
  proxyStatus: "direct" | "proxied" | "unavailable" = "unavailable",
): Response {
  return new Response(JSON.stringify({ ok: false, errorCode }), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": NO_STORE,
      "x-humanthread-proxy-route": proxyStatus,
    },
  });
}

const consumedTickets = new Map<string, number>();

/**
 * Process-local replay guard. The tenant gateway is still authoritative (its
 * SQLite store survives restarts), but this prevents a duplicated browser
 * request from consuming a second ticket needlessly.
 */
function consumePlatformTicket(jti: string): boolean {
  const now = Date.now();
  for (const [key, expiresAt] of consumedTickets) {
    if (expiresAt <= now) consumedTickets.delete(key);
  }
  if (consumedTickets.has(jti)) return false;
  consumedTickets.set(jti, now + 5 * 60_000);
  return true;
}

export function createDefaultGatewayProxyDependencies(): GatewayProxyRouteDependencies {
  return {
    async resolveActor(request) {
      try {
        const actor = await resolveWorkbenchApiActor(request);
        return { userId: actor.userId };
      } catch {
        return null;
      }
    },
    async resolveTarget({ userId, gatewayGroupId, now }) {
      const group = await prisma.gatewayHaGroup.findUnique({
        where: { id: gatewayGroupId },
        select: { companyDigest: true, archivedAt: true },
      });
      if (!group || group.archivedAt) return null;
      const memberships = await prisma.companyMember.findMany({
        where: { userId, status: "active", role: { in: ["owner", "admin"] } },
        select: { companyId: true },
      });
      const companyId = memberships
        .map((membership) => membership.companyId)
        .find((candidate) => gatewayCompanyDigest(candidate) === group.companyDigest);
      if (!companyId) return null;
      const target = await readGatewayManagementLaunchTarget({
        companyId,
        gatewayGroupId,
        now,
      });
      if (!target) return null;
      return {
        companyId,
        gatewayGroupId: target.gatewayGroupId,
        nodeId: target.node.id,
        endpoint: target.endpoint,
      };
    },
    issueTicket(input) {
      const signingKey = resolveGatewayLaunchSigningKey();
      const { grant, claims } = issueGatewayProxyGrant({
        userId: input.userId,
        companyId: input.companyId,
        haGroupId: input.haGroupId,
        nodeId: input.nodeId,
        purpose: input.purpose,
        path: input.path,
        issuedAt: input.issuedAt,
        expiresAt: input.expiresAt,
        jti: input.jti,
      }, signingKey.signer);
      return { ticket: grant, claims };
    },
    async probeDirect({ endpoint, signal }) {
      const response = await fetch(new URL("/gateway/health", endpoint), {
        method: "GET",
        redirect: "manual",
        cache: "no-store",
        signal,
      });
      return response.ok;
    },
    async forward({ endpoint, purpose, method, path, ticket, request, signal }) {
      const headers = new Headers({ [TICKET_HEADER]: ticket });
      for (const name of [
        "accept",
        "accept-language",
        "content-type",
        "content-length",
        "range",
        "if-match",
        "if-none-match",
        "if-modified-since",
        "if-unmodified-since",
      ]) {
        const value = request.headers.get(name);
        if (value !== null) headers.set(name, value);
      }
      const hasBody = method !== "GET" && method !== "HEAD";
      const init: RequestInit & { duplex?: "half" } = {
        method,
        headers,
        redirect: "manual",
        cache: "no-store",
        signal,
      };
      if (hasBody && request.body) {
        init.body = request.body;
        init.duplex = "half";
      }
      return fetch(new URL(`/gateway/${purpose}${path}`, endpoint), init);
    },
    consumeTicket: consumePlatformTicket,
    async forwardViaTunnel({ gatewayId, method, path, headers, body }) {
      const tunnelId = await enqueueTunnelRequest({
        gatewayId,
        method,
        path,
        headers,
        body,
      });
      const response = await waitForTunnelResponse(tunnelId);
      if (!response) return null;
      const responseHeaders = new Headers(response.headers);
      responseHeaders.set("cache-control", NO_STORE);
      responseHeaders.set("x-humanthread-proxy-route", "tunnel");
      return new Response(response.body as unknown as BodyInit, {
        status: response.status,
        headers: responseHeaders,
      });
    },
    now: () => new Date(),
  };
}

const route = createGatewayProxyRoute(createDefaultGatewayProxyDependencies());

export const GET = route.GET;
export const HEAD = route.HEAD;
export const POST = route.POST;
export const PUT = route.PUT;
export const PATCH = route.PATCH;
export const DELETE = route.DELETE;
