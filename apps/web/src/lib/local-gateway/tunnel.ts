import { createHash, randomUUID } from "node:crypto";

import { prisma } from "@humanthread/db";

const TUNNEL_TIMEOUT_MS = 30_000;
const DISPATCH_TIMEOUT_MS = 5_000;
const FORBIDDEN_REQUEST_HEADERS = new Set(["cookie", "authorization", "host", "content-length", "connection"]);
const SAFE_RESPONSE_HEADERS = new Set(["content-type", "cache-control", "content-disposition", "etag", "last-modified"]);

export interface TunnelRequestRecord {
  id: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Uint8Array | null;
}

function digest(value: string): string {
  return createHash("md5").update(value).digest("hex");
}

export function sanitizeTunnelRequestHeaders(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of headers.entries()) {
    const key = name.toLowerCase();
    if (FORBIDDEN_REQUEST_HEADERS.has(key)) continue;
    if (key === "x-ht-proxy-ticket") {
      result[key] = value;
      continue;
    }
    if (key.startsWith("x-ht-") || key.startsWith("x-forwarded-")) continue;
    result[key] = value;
  }
  return result;
}

export function sanitizeTunnelResponseHeaders(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of headers.entries()) {
    const key = name.toLowerCase();
    if (SAFE_RESPONSE_HEADERS.has(key)) result[key] = value;
  }
  return result;
}

export async function enqueueTunnelRequest(input: {
  gatewayId: string;
  method: string;
  path: string;
  headers: Headers;
  body: Uint8Array | null;
}): Promise<string> {
  const now = new Date();
  const id = digest(`tunnel-request\0${input.gatewayId}\0${randomUUID()}`);
  await prisma.gatewayTunnelRequest.create({
    data: {
      id,
      gatewayId: input.gatewayId,
      method: input.method.slice(0, 8),
      path: input.path.slice(0, 2048),
      requestHeaders: sanitizeTunnelRequestHeaders(input.headers),
      requestBody: input.body ? Buffer.from(input.body) : null,
      createdAt: now,
      expiresAt: new Date(now.getTime() + TUNNEL_TIMEOUT_MS),
    },
  });
  return id;
}

export async function takeTunnelRequest(gatewayId: string): Promise<TunnelRequestRecord | null> {
  const now = new Date();
  const candidate = await prisma.gatewayTunnelRequest.findFirst({
    where: { gatewayId, completedAt: null, dispatchedAt: null, expiresAt: { gt: now } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  if (!candidate) return null;
  const claimed = await prisma.gatewayTunnelRequest.updateMany({
    where: { id: candidate.id, completedAt: null, dispatchedAt: null },
    data: { dispatchedAt: now },
  });
  if (claimed.count !== 1) return null;
  return {
    id: candidate.id,
    method: candidate.method,
    path: candidate.path,
    headers: candidate.requestHeaders as Record<string, string>,
    body: candidate.requestBody ? new Uint8Array(candidate.requestBody) : null,
  };
}

export async function completeTunnelRequest(input: {
  gatewayId: string;
  id: string;
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
}): Promise<boolean> {
  const result = await prisma.gatewayTunnelRequest.updateMany({
    where: { id: input.id, gatewayId: input.gatewayId, completedAt: null },
    data: {
      responseStatus: input.status,
      responseHeaders: input.headers,
      responseBody: Buffer.from(input.body),
      completedAt: new Date(),
    },
  });
  return result.count === 1;
}

export async function waitForTunnelResponse(id: string): Promise<{
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
} | null> {
  const deadline = Date.now() + TUNNEL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const row = await prisma.gatewayTunnelRequest.findUnique({ where: { id } });
    if (!row) return null;
    if (row.completedAt && row.responseStatus !== null) {
      return {
        status: row.responseStatus,
        headers: (row.responseHeaders ?? {}) as Record<string, string>,
        body: new Uint8Array(row.responseBody ?? new Uint8Array()),
      };
    }
    const remaining = Math.min(500, Math.max(1, deadline - Date.now()));
    await new Promise((resolve) => setTimeout(resolve, remaining));
  }
  return null;
}

export async function expireTunnelRequests(): Promise<number> {
  const result = await prisma.gatewayTunnelRequest.deleteMany({
    where: { OR: [{ expiresAt: { lt: new Date() } }, { dispatchedAt: { lt: new Date(Date.now() - DISPATCH_TIMEOUT_MS) }, completedAt: null }] },
  });
  return result.count;
}
