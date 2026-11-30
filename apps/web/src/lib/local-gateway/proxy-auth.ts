const PATH_MAX_LENGTH = 512;
const CLOCK_SKEW_MS = 5_000;
const JTI_PATTERN = /^[A-Za-z0-9._~-]{16,160}$/u;

export type ProxyPurpose = "admin" | "cli" | "tui" | "html" | "upload" | "download" | "callback";

export interface ProxyTicketClaims {
  version: 1;
  jti: string;
  audience: "gateway";
  userId: string;
  companyId: string;
  haGroupId: string;
  nodeId: string;
  purpose: ProxyPurpose;
  path: string;
  issuedAt: string;
  expiresAt: string;
}

export interface PlatformProxySession {
  userId: string;
  companyId: string;
}

export type ProxyRouteStatus = "direct" | "proxied" | "unavailable" | "stale_ticket";

export interface ProxyDecision {
  allowed: boolean;
  status: ProxyRouteStatus;
  code: string | null;
}

export interface AuthorizeProxyRequestInput {
  platformSession: PlatformProxySession;
  ticket: ProxyTicketClaims;
  companyId: string;
  haGroupId: string;
  method: string;
  path: string;
  purpose?: ProxyPurpose;
  directAvailable?: boolean;
  now?: Date;
  /**
   * Platform-side one-time consumption. The gateway remains authoritative for
   * ticket replay (its SQLite store survives the request), but the platform
   * keeps a short-lived local guard so a replayed browser request is rejected
   * before it reaches the tenant's gateway.
   */
  consume?: (jti: string) => boolean;
}

export const PROXY_PURPOSE_METHODS: Record<ProxyPurpose, readonly string[]> = {
  admin: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
  cli: ["GET", "POST"],
  tui: ["GET", "POST"],
  html: ["GET", "HEAD"],
  upload: ["POST", "PUT", "PATCH"],
  download: ["GET", "HEAD"],
  callback: ["POST"],
};

/**
 * Reads are the default transport for a page; writes are uploads. An
 * administrative mutation is only used for DELETE because the gateway's page
 * UI performs configuration changes through upload/admin purposes.
 */
export function proxyPurposeForMethod(method: string): ProxyPurpose | null {
  switch (method.toUpperCase()) {
    case "GET":
    case "HEAD":
      return "html";
    case "POST":
    case "PUT":
    case "PATCH":
      return "upload";
    case "DELETE":
      return "admin";
    default:
      return null;
  }
}

export function isProxyMethodAllowed(purpose: ProxyPurpose, method: string): boolean {
  return PROXY_PURPOSE_METHODS[purpose].includes(method);
}

export function isSafeProxyPath(value: string): boolean {
  if (typeof value !== "string" || value.length === 0 || value.length > PATH_MAX_LENGTH) return false;
  if (!value.startsWith("/") || value.startsWith("//")) return false;
  if (/[\u0000-\u001F\u007F]/u.test(value) || value.includes("\\")) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u.test(value)) return false;
  const lowered = value.toLowerCase();
  if (lowered.includes("%2e") || lowered.includes("%2f") || lowered.includes("%5c") || lowered.includes("%00")) {
    return false;
  }
  const [pathname = "", query = ""] = value.split("?", 2);
  for (const segment of pathname.split("/")) {
    if (segment === "." || segment === "..") return false;
  }
  for (const pair of query.split("&")) {
    const name = (pair.split("=", 1)[0] ?? "").toLowerCase();
    if (["ticket", "token", "grant", "authorization", "cookie"].includes(name)) return false;
  }
  return true;
}

/**
 * Single decision point for the platform proxy: session, company, HA group,
 * user, purpose, method, path, expiry and one-time consumption must all agree.
 * `direct` and `proxied` are both allowed states; `stale_ticket` distinguishes
 * "expired or already used" from an ordinary authorization failure so the UI
 * can ask for a new launch link instead of retrying forever.
 */
export function authorizeProxyRequest(input: AuthorizeProxyRequestInput): ProxyDecision {
  const claims = input.ticket;
  const now = input.now ?? new Date();
  if (!isSafeProxyPath(input.path)) return unavailable("proxy_path_invalid");
  if (!claims || typeof claims !== "object" || claims.version !== 1
    || claims.audience !== "gateway"
    || typeof claims.jti !== "string" || !JTI_PATTERN.test(claims.jti)
    || !validScopeValue(claims.userId) || !validScopeValue(claims.companyId)
    || !validScopeValue(claims.haGroupId) || !validScopeValue(claims.nodeId)
    || typeof claims.purpose !== "string" || !(claims.purpose in PROXY_PURPOSE_METHODS)
    || typeof claims.path !== "string" || !isSafeProxyPath(claims.path)) {
    return unavailable("proxy_ticket_invalid");
  }
  const issuedAt = Date.parse(claims.issuedAt);
  const expiresAt = Date.parse(claims.expiresAt);
  if (!Number.isFinite(issuedAt) || !Number.isFinite(expiresAt) || expiresAt <= issuedAt) {
    return unavailable("proxy_ticket_invalid");
  }
  if (issuedAt > now.getTime() + CLOCK_SKEW_MS) return unavailable("proxy_ticket_invalid");
  if (expiresAt <= now.getTime()) return stale("proxy_ticket_expired");

  if (input.platformSession.companyId !== input.companyId
    || claims.companyId !== input.companyId
    || input.platformSession.userId !== claims.userId) {
    return unavailable("proxy_scope_mismatch");
  }
  if (claims.haGroupId !== input.haGroupId) return unavailable("proxy_scope_mismatch");

  const purpose = input.purpose ?? proxyPurposeForMethod(input.method);
  if (!purpose || claims.purpose !== purpose) return unavailable("proxy_method_not_allowed");
  if (!isProxyMethodAllowed(purpose, input.method)) return unavailable("proxy_method_not_allowed");

  if (claims.path !== input.path) return unavailable("proxy_path_mismatch");

  if (input.consume && !input.consume(claims.jti)) {
    return stale("proxy_ticket_replayed");
  }

  return {
    allowed: true,
    status: input.directAvailable ? "direct" : "proxied",
    code: null,
  };
}

export interface ProxyReadModel {
  status: number;
  contentType: string | null;
  body: string;
}

export interface ProxyReadModelComparison {
  equivalent: boolean;
  differences: Array<"status" | "contentType" | "body">;
}

/**
 * Direct and proxied reads must present the same document to the member. The
 * route tests call this instead of asserting on transport headers, which are
 * allowed to differ (probe hints, request ids, hop-by-hop metadata).
 */
export function compareProxyReadModels(
  direct: ProxyReadModel,
  proxied: ProxyReadModel,
): ProxyReadModelComparison {
  const differences: ProxyReadModelComparison["differences"] = [];
  if (direct.status !== proxied.status) differences.push("status");
  if (normalizeContentType(direct.contentType) !== normalizeContentType(proxied.contentType)) {
    differences.push("contentType");
  }
  if (direct.body !== proxied.body) differences.push("body");
  return { equivalent: differences.length === 0, differences };
}

export function proxyReadModelsEquivalent(direct: ProxyReadModel, proxied: ProxyReadModel): boolean {
  return compareProxyReadModels(direct, proxied).equivalent;
}

function normalizeContentType(value: string | null): string | null {
  return value === null ? null : value.split(";", 1)[0]!.trim().toLowerCase();
}

function validScopeValue(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 191;
}

function unavailable(code: string): ProxyDecision {
  return { allowed: false, status: "unavailable", code };
}

function stale(code: string): ProxyDecision {
  return { allowed: false, status: "stale_ticket", code };
}
