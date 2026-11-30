import { randomBytes, sign, type KeyObject } from "node:crypto";

const GRANT_PREFIX = "htlt";
const MAX_LIFETIME_MS = 60_000;
const MAX_PROXY_PATH_LENGTH = 512;

/**
 * The administrator launch flow keeps its fixed purpose/path. The proxy flow
 * needs the same signed envelope with a purpose and a safe relative path, so
 * both share one canonical signing message and one verifier.
 */
export type GatewayLaunchPurpose = "admin" | "cli" | "tui" | "html" | "upload" | "download" | "callback";

export interface GatewayLaunchGrantClaims {
  version: 1;
  jti: string;
  audience: "gateway";
  userId: string;
  companyId: string;
  haGroupId: string;
  nodeId: string;
  purpose: GatewayLaunchPurpose;
  path: string;
  issuedAt: string;
  expiresAt: string;
}

export function issueGatewayLaunchGrant(
  input: Omit<GatewayLaunchGrantClaims, "version" | "audience" | "purpose" | "path" | "jti"> & {
    jti?: string;
  },
  signer: KeyObject,
): { grant: string; claims: GatewayLaunchGrantClaims } {
  if ("path" in input) throw new Error("Gateway launch grant destination is fixed");
  const issuedAt = new Date(input.issuedAt);
  const expiresAt = new Date(input.expiresAt);
  if (!Number.isFinite(issuedAt.getTime()) || !Number.isFinite(expiresAt.getTime())) {
    throw new Error("Gateway launch grant timestamps are invalid");
  }
  if (expiresAt <= issuedAt || expiresAt.getTime() - issuedAt.getTime() > MAX_LIFETIME_MS) {
    throw new Error("Gateway launch grant lifetime must be positive and at most 60 seconds");
  }
  const claims: GatewayLaunchGrantClaims = {
    version: 1,
    jti: input.jti ?? randomBytes(24).toString("base64url"),
    audience: "gateway",
    userId: input.userId,
    companyId: input.companyId,
    haGroupId: input.haGroupId,
    nodeId: input.nodeId,
    purpose: "admin",
    path: "/",
    issuedAt: issuedAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
  };
  validateClaims(claims);
  const payload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  const signature = sign(null, Buffer.from(signingMessage(claims), "utf8"), signer)
    .toString("base64url");
  return { grant: `${GRANT_PREFIX}.${payload}.${signature}`, claims };
}

export function normalizeGatewayProxyPath(value: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_PROXY_PATH_LENGTH) {
    throw new Error("Gateway proxy path is invalid");
  }
  if (!value.startsWith("/") || value.startsWith("//")) throw new Error("Gateway proxy path is invalid");
  if (/[\u0000-\u001F\u007F]/u.test(value) || value.includes("\\")) {
    throw new Error("Gateway proxy path is invalid");
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u.test(value)) throw new Error("Gateway proxy path is invalid");
  const lowered = value.toLowerCase();
  if (lowered.includes("%2e") || lowered.includes("%2f") || lowered.includes("%5c") || lowered.includes("%00")) {
    throw new Error("Gateway proxy path is invalid");
  }
  const [pathname = "", query = ""] = value.split("?", 2);
  for (const segment of pathname.split("/")) {
    if (segment === "." || segment === "..") throw new Error("Gateway proxy path is invalid");
  }
  for (const pair of query.split("&")) {
    const name = (pair.split("=", 1)[0] ?? "").toLowerCase();
    if (["ticket", "token", "grant", "authorization", "cookie"].includes(name)) {
      throw new Error("Gateway proxy path is invalid");
    }
  }
  return value;
}

export interface GatewayProxyGrantInput {
  userId: string;
  companyId: string;
  haGroupId: string;
  nodeId: string;
  purpose: Exclude<GatewayLaunchPurpose, "admin"> | "admin";
  path: string;
  issuedAt: string;
  expiresAt: string;
  jti?: string;
}

export function issueGatewayProxyGrant(
  input: GatewayProxyGrantInput,
  signer: KeyObject,
): { grant: string; claims: GatewayLaunchGrantClaims } {
  const issuedAt = new Date(input.issuedAt);
  const expiresAt = new Date(input.expiresAt);
  if (!Number.isFinite(issuedAt.getTime()) || !Number.isFinite(expiresAt.getTime())) {
    throw new Error("Gateway launch grant timestamps are invalid");
  }
  if (expiresAt <= issuedAt || expiresAt.getTime() - issuedAt.getTime() > MAX_LIFETIME_MS) {
    throw new Error("Gateway launch grant lifetime must be positive and at most 60 seconds");
  }
  const claims: GatewayLaunchGrantClaims = {
    version: 1,
    jti: input.jti ?? randomBytes(24).toString("base64url"),
    audience: "gateway",
    userId: input.userId,
    companyId: input.companyId,
    haGroupId: input.haGroupId,
    nodeId: input.nodeId,
    purpose: input.purpose,
    path: normalizeGatewayProxyPath(input.path),
    issuedAt: issuedAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
  };
  validateClaims(claims);
  const payload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  const signature = sign(null, Buffer.from(signingMessage(claims), "utf8"), signer)
    .toString("base64url");
  return { grant: `${GRANT_PREFIX}.${payload}.${signature}`, claims };
}

export function gatewayLaunchSigningMessage(claims: GatewayLaunchGrantClaims): string {
  return JSON.stringify({
    domain: "humanthread-gateway-launch-ticket-v1",
    version: claims.version,
    jti: claims.jti,
    audience: claims.audience,
    userId: claims.userId,
    companyId: claims.companyId,
    haGroupId: claims.haGroupId,
    nodeId: claims.nodeId,
    purpose: claims.purpose,
    path: claims.path,
    issuedAt: claims.issuedAt,
    expiresAt: claims.expiresAt,
  });
}

function signingMessage(claims: GatewayLaunchGrantClaims): string {
  return gatewayLaunchSigningMessage(claims);
}

function validateClaims(claims: GatewayLaunchGrantClaims): void {
  if (!/^[A-Za-z0-9._~-]{16,160}$/u.test(claims.jti)) {
    throw new Error("Gateway launch grant jti is invalid");
  }
  for (const value of [claims.userId, claims.companyId, claims.haGroupId, claims.nodeId]) {
    if (typeof value !== "string" || !value.trim() || value.length > 191) {
      throw new Error("Gateway launch grant scope is invalid");
    }
  }
  if (claims.purpose === "admin") {
    normalizeLaunchPath(claims.path);
  } else {
    normalizeGatewayProxyPath(claims.path);
  }
}

function normalizeLaunchPath(value: string): string {
  if (value === "/") return value;
  const match = /^\/\?projectId=([A-Za-z0-9._~-]{1,191})$/u.exec(value);
  if (!match?.[1] || match[1] === "." || match[1] === "..") {
    throw new Error("Gateway launch grant path is invalid");
  }
  return value;
}
