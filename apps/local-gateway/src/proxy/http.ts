import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { Readable } from "node:stream";
import { createPublicKey, type KeyObject } from "node:crypto";

import {
  isProxyMethodAllowed,
  isProxyPurpose,
  attestProxyTicket,
  consumeProxyTicket,
  type ProxyPurpose,
} from "./ticket";
import { assertSafeProxyPath } from "./ticket";
import { ProxyUpstreamError, proxyUpstreamRequest } from "./upstream";
import { MANAGEMENT_SESSION_COOKIE } from "../settings/management-session";
import type { LaunchTicketStore } from "../settings/launch-ticket";

const GATEWAY_PREFIX = "/gateway/";
const TICKET_HEADER = "x-ht-proxy-ticket";
const HEALTH_PATH = "/gateway/health";

export interface GatewayProxyHttpDependencies {
  scope: {
    companyId: string;
    haGroupId: string;
    nodeId: string;
  };
  resolvePlatformPublicKey: () => Promise<KeyObject>;
  gatewayPublicKey: KeyObject;
  gatewayPrivateKey: KeyObject;
  ticketStore: LaunchTicketStore;
  sessionStore?: {
    create(input: {
      userId: string;
      companyId: string;
      haGroupId: string;
      nodeId: string;
    }, now?: Date): string;
  };
  upstream: {
    baseUrl: string;
    maxUploadBytes?: number;
    maxDownloadBytes?: number;
    timeoutMs?: number;
  };
  now?: () => Date;
  role?: "leader" | "standby";
}

/**
 * Minimal gateway entry for the platform proxy. It authenticates one
 * single-use purpose-scoped ticket, then forwards the request to the gateway's
 * own loopback management/page endpoint with a freshly minted server-side
 * session. The ticket, the platform cookie and the management cookie never
 * appear in the browser-facing response.
 */
export async function handleGatewayProxyHttpRequest(
  request: IncomingMessage,
  response: ServerResponse,
  dependencies: GatewayProxyHttpDependencies,
): Promise<void> {
  const url = new URL(request.url ?? "/", "http://gateway.local");
  const method = (request.method ?? "GET").toUpperCase();

  if (url.pathname === HEALTH_PATH || url.pathname === `${HEALTH_PATH}/`) {
    if (method !== "GET" && method !== "HEAD") {
      sendJson(response, 405, { ok: false, errorCode: "method_not_allowed" });
      return;
    }
    sendJson(response, 200, {
      ok: true,
      service: "humanthread-gateway-proxy",
      ...(dependencies.role === undefined ? {} : { role: dependencies.role }),
    });
    return;
  }

  if (!url.pathname.startsWith(GATEWAY_PREFIX)) {
    sendJson(response, 404, { ok: false, errorCode: "not_found" });
    return;
  }

  const rest = url.pathname.slice(GATEWAY_PREFIX.length);
  const segments = rest.split("/");
  const purposeRaw = segments.shift() ?? "";
  if (!isProxyPurpose(purposeRaw)) {
    sendJson(response, 404, { ok: false, errorCode: "proxy_purpose_invalid" });
    return;
  }
  const purpose: ProxyPurpose = purposeRaw;
  const upstreamPath = `/${segments.join("/")}${url.search}`;

  let safePath: string;
  try {
    safePath = assertSafeProxyPath(upstreamPath);
  } catch {
    sendJson(response, 400, { ok: false, errorCode: "proxy_path_invalid" });
    return;
  }

  if (!isProxyMethodAllowed(purpose, method)) {
    sendJson(response, 403, { ok: false, errorCode: "launch_ticket_method_not_allowed" });
    return;
  }

  const ticket = headerValue(request, TICKET_HEADER);
  if (!ticket) {
    sendJson(response, 401, { ok: false, errorCode: "proxy_ticket_missing" });
    return;
  }

  let platformPublicKey: KeyObject;
  try {
    platformPublicKey = await dependencies.resolvePlatformPublicKey();
  } catch {
    sendJson(response, 503, { ok: false, errorCode: "gateway_management_key_unavailable" });
    return;
  }

  let attestedTicket: string;
  try {
    attestedTicket = ticket.split(".").length === 4
      ? ticket
      : attestProxyTicket(ticket, dependencies.gatewayPrivateKey);
  } catch {
    sendJson(response, 401, { ok: false, errorCode: "launch_ticket_invalid" });
    return;
  }
  const now = (dependencies.now ?? (() => new Date()))();
  const consumed = consumeProxyTicket({
    ticket: attestedTicket,
    platformPublicKey,
    gatewayPublicKey: dependencies.gatewayPublicKey,
    store: dependencies.ticketStore,
    companyId: dependencies.scope.companyId,
    haGroupId: dependencies.scope.haGroupId,
    nodeId: dependencies.scope.nodeId,
    purpose,
    method,
    path: safePath,
    now,
    clock: dependencies.now ?? (() => new Date()),
  });
  if (!consumed.ok) {
    sendJson(response, ticketFailureStatus(consumed.code), {
      ok: false,
      errorCode: consumed.code,
    });
    return;
  }

  const extraHeaders: Record<string, string> = {
    "x-humanthread-gateway-proxy": purpose,
  };
  if (dependencies.sessionStore) {
    const token = dependencies.sessionStore.create({
      userId: consumed.claims.userId,
      companyId: dependencies.scope.companyId,
      haGroupId: dependencies.scope.haGroupId,
      nodeId: dependencies.scope.nodeId,
    }, now);
    extraHeaders.cookie = `${MANAGEMENT_SESSION_COOKIE}=${token}`;
  }

  let upstreamResponse: Response;
  try {
    upstreamResponse = await proxyUpstreamRequest({
      request: toLoopbackRequest(request, method, safePath),
      path: safePath,
      extraHeaders,
    }, dependencies.upstream);
  } catch (error) {
    if (error instanceof ProxyUpstreamError) {
      sendJson(response, error.status, { ok: false, errorCode: error.code });
      return;
    }
    sendJson(response, 503, { ok: false, errorCode: "proxy_upstream_unavailable" });
    return;
  }

  await streamResponse(response, upstreamResponse);
}

/**
 * The live-relay WS bridge module is implemented and tested, but the gateway
 * runtime does not yet own a WebSocket server. Returning an explicit 501 keeps
 * platforms from assuming a working upgrade while still exposing the pending
 * state in a stable header.
 */
export function handleGatewayProxyUpgrade(
  request: IncomingMessage,
  socket: Duplex,
  _head: Buffer,
  _dependencies: GatewayProxyHttpDependencies,
): boolean {
  const url = new URL(request.url ?? "/", "http://gateway.local");
  if (!url.pathname.startsWith("/gateway/")) return false;
  const body = JSON.stringify({
    ok: false,
    errorCode: "gateway_proxy_websocket_not_configured",
    status: "pending:platform_websocket_proxy_not_verified",
  });
  socket.write([
    "HTTP/1.1 501 Not Implemented",
    "content-type: application/json; charset=utf-8",
    "cache-control: no-store",
    "x-humanthread-proxy-status: pending:platform_websocket_proxy_not_verified",
    `content-length: ${Buffer.byteLength(body)}`,
    "connection: close",
    "",
    body,
  ].join("\r\n"));
  socket.end();
  return true;
}

export function createPlatformPublicKeyResolver(input: {
  database: {
    getMeta(key: string): string | null;
    setMeta(key: string, value: string): void;
  };
  apiBaseUrl: string;
  fetch?: typeof fetch;
}): () => Promise<KeyObject> {
  return async () => {
    // The platform management key is derived from HUMANTHREAD_WEB_SESSION_SECRET.
    // A production secret rotation must not leave the gateway pinned to the old
    // key in SQLite, so resolve the current discovery document on every use.
    const response = await (input.fetch ?? fetch)(
      new URL("/api/gateway/management-key", input.apiBaseUrl).toString(),
      { headers: { accept: "application/json" } },
    );
    if (!response.ok) throw new Error("gateway_management_key_unavailable");
    const raw = JSON.stringify(await response.json());
    const key = publicKeyFromDiscovery(raw);
    if (!key) throw new Error("gateway_management_key_invalid");
    input.database.setMeta("management.platformKey", raw);
    return key;
  };
}

function publicKeyFromDiscovery(raw: string): KeyObject | null {
  try {
    const payload = JSON.parse(raw) as {
      version?: unknown;
      algorithm?: unknown;
      publicKeyJwk?: { kty?: unknown; crv?: unknown; x?: unknown };
    };
    const jwk = payload.publicKeyJwk;
    if (payload.version !== 1 || payload.algorithm !== "Ed25519"
      || !jwk || jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || typeof jwk.x !== "string") {
      return null;
    }
    return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: jwk.x }, format: "jwk" });
  } catch {
    return null;
  }
}

function toLoopbackRequest(
  request: IncomingMessage,
  method: string,
  path: string,
): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined || Array.isArray(value)) continue;
    const lowered = name.toLowerCase();
    // Content-Length is recomputed from the streamed body; keeping the
    // declaration here would make undici reject a legitimate chunked upload.
    if (lowered === "host" || lowered === "content-length" || lowered === "transfer-encoding") continue;
    headers.set(lowered, value);
  }
  const hasBody = method !== "GET" && method !== "HEAD";
  const init: RequestInit & { duplex?: "half" } = { method, headers };
  if (hasBody) {
    init.body = Readable.toWeb(request) as ReadableStream<Uint8Array>;
    init.duplex = "half";
  }
  return new Request(`http://gateway.loopback${path}`, init);
}

async function streamResponse(response: ServerResponse, upstream: Response): Promise<void> {
  const headers: Record<string, string> = {
    "cache-control": "no-store",
  };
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
    if (value !== null) headers[name] = value;
  }
  response.writeHead(upstream.status, headers);
  if (!upstream.body) {
    response.end();
    return;
  }
  try {
    for await (const chunk of upstream.body) {
      if (!response.write(Buffer.from(chunk))) {
        await new Promise<void>((resolve) => response.once("drain", resolve));
      }
    }
    response.end();
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error
      ? String(error.code)
      : "proxy_stream_failed";
    response.destroy(Object.assign(new Error(code), { code }));
  }
}

function ticketFailureStatus(code: string): number {
  switch (code) {
    case "launch_ticket_consumed":
      return 409;
    case "launch_ticket_expired":
      return 401;
    case "launch_ticket_invalid":
      return 401;
    case "launch_ticket_method_not_allowed":
      return 403;
    default:
      return 403;
  }
}

function headerValue(request: IncomingMessage, name: string): string | null {
  const value = request.headers[name];
  if (Array.isArray(value)) return value[0]?.trim() || null;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const payload = Buffer.from(JSON.stringify(body));
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(payload.byteLength),
    "cache-control": "no-store",
  });
  response.end(payload);
}
