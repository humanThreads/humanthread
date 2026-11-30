import { sign, verify, type KeyObject } from "node:crypto";

const TICKET_PREFIX = "htlt";
const MAX_LIFETIME_MS = 60_000;
export const MAX_LAUNCH_PATH_LENGTH = 512;
export const LAUNCH_PURPOSES = [
  "admin",
  "cli",
  "tui",
  "html",
  "upload",
  "download",
  "callback",
] as const;
export type LaunchPurpose = (typeof LAUNCH_PURPOSES)[number];
const CLOCK_SKEW_MS = 5_000;
const MAX_TICKET_LENGTH = 8_192;
const GRANT_PATTERN = /^htlt\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/u;
const TICKET_PATTERN = /^htlt\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/u;

export interface LaunchGrantClaims {
  version: 1;
  jti: string;
  audience: "gateway";
  userId: string;
  companyId: string;
  haGroupId: string;
  nodeId: string;
  purpose: LaunchPurpose;
  path: string;
  issuedAt: string;
  expiresAt: string;
}

export interface LaunchTicketStore {
  consume(jti: string, expiresAt: Date): boolean;
}

export type LaunchTicketConsumption =
  | { ok: true; claims: LaunchGrantClaims }
  | {
      ok: false;
      code:
        | "launch_ticket_consumed"
        | "launch_ticket_expired"
        | "launch_ticket_invalid"
        | "launch_ticket_method_not_allowed"
        | "launch_ticket_scope_mismatch";
    };

export function issueLaunchGrant(claims: LaunchGrantClaims, platformPrivateKey: KeyObject): string {
  validateClaims(claims, "issue", new Date(claims.issuedAt));
  const payload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  const signature = sign(null, Buffer.from(launchTicketSigningMessage(claims), "utf8"), platformPrivateKey)
    .toString("base64url");
  return `${TICKET_PREFIX}.${payload}.${signature}`;
}

export function attestLaunchTicket(grant: string, gatewayPrivateKey: KeyObject): string {
  const match = grant.match(GRANT_PATTERN);
  if (!match?.[1] || !match[2] || grant.length > MAX_TICKET_LENGTH) {
    throw new Error("launch ticket grant is invalid");
  }
  const attestation = sign(null, Buffer.from(grant, "utf8"), gatewayPrivateKey).toString("base64url");
  return `${grant}.${attestation}`;
}

/**
 * Paths are relative routes on the gateway itself. Absolute URLs, traversal,
 * encoded traversal, backslashes and credential-bearing query names are all
 * rejected before a ticket is signed so a ticket can never be replayed as an
 * open-proxy redirect to another host.
 */
export function normalizeLaunchPath(value: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_LAUNCH_PATH_LENGTH) {
    throw new Error("launch ticket path is invalid");
  }
  if (!value.startsWith("/") || value.startsWith("//")) {
    throw new Error("launch ticket path is invalid");
  }
  if (/[\u0000-\u001F\u007F]/u.test(value) || value.includes("\\")) {
    throw new Error("launch ticket path is invalid");
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u.test(value)) {
    throw new Error("launch ticket path is invalid");
  }
  const lowered = value.toLowerCase();
  if (lowered.includes("%2e") || lowered.includes("%2f") || lowered.includes("%5c") || lowered.includes("%00")) {
    throw new Error("launch ticket path is invalid");
  }
  const [pathname = "", query = ""] = value.split("?", 2);
  for (const segment of pathname.split("/")) {
    if (segment === "." || segment === "..") throw new Error("launch ticket path is invalid");
  }
  for (const pair of query.split("&")) {
    const name = (pair.split("=", 1)[0] ?? "").toLowerCase();
    if (name === "ticket" || name === "token" || name === "grant" || name === "authorization" || name === "cookie") {
      throw new Error("launch ticket path is invalid");
    }
  }
  return value;
}

export function launchTicketSigningMessage(claims: LaunchGrantClaims): string {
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

export function consumeLaunchTicket(input: {
  ticket: string;
  platformPublicKey: KeyObject;
  gatewayPublicKey: KeyObject;
  store: LaunchTicketStore;
  companyId: string;
  haGroupId: string;
  nodeId: string;
  purpose: LaunchPurpose;
  userId?: string;
  method?: string;
  allowedMethods?: readonly string[];
  now: Date;
  clock?: () => Date;
  path?: string;
}): LaunchTicketConsumption {
  if (typeof input.ticket !== "string" || input.ticket.length > MAX_TICKET_LENGTH) return invalid();
  const match = input.ticket.match(TICKET_PATTERN);
  if (!match?.[1] || !match[2] || !match[3]) return invalid();
  let claims: LaunchGrantClaims;
  try {
    claims = parseClaims(JSON.parse(Buffer.from(match[1], "base64url").toString("utf8")));
    validateClaims(claims, "consume", (input.clock ?? (() => input.now))());
    if (input.now.getTime() > Date.parse(claims.expiresAt)) {
      return { ok: false, code: "launch_ticket_expired" };
    }
    const grant = `${TICKET_PREFIX}.${match[1]}.${match[2]}`;
    const platformValid = verify(
      null,
      Buffer.from(launchTicketSigningMessage(claims), "utf8"),
      input.platformPublicKey,
      Buffer.from(match[2], "base64url"),
    );
    const gatewayValid = verify(
      null,
      Buffer.from(grant, "utf8"),
      input.gatewayPublicKey,
      Buffer.from(match[3], "base64url"),
    );
    if (!platformValid || !gatewayValid) return invalid();
  } catch {
    return invalid();
  }
  if (
    claims.companyId !== input.companyId
    || claims.haGroupId !== input.haGroupId
    || claims.nodeId !== input.nodeId
    || claims.purpose !== input.purpose
    || (input.userId !== undefined && claims.userId !== input.userId)
    || (input.path !== undefined && claims.path !== input.path)
  ) {
    return { ok: false, code: "launch_ticket_scope_mismatch" };
  }
  if (input.method !== undefined || input.allowedMethods !== undefined) {
    // Method is checked against the purpose policy before the one-time store is
    // touched, so a rejected request cannot burn the ticket.
    if (typeof input.method !== "string"
      || !/^[A-Z]{3,8}$/u.test(input.method)
      || (input.allowedMethods !== undefined && !input.allowedMethods.includes(input.method))) {
      return { ok: false, code: "launch_ticket_method_not_allowed" };
    }
  }
  if (!input.store.consume(claims.jti, new Date(claims.expiresAt))) {
    return { ok: false, code: "launch_ticket_consumed" };
  }
  return { ok: true, claims };
}

export function createSqliteLaunchTicketStore(database: {
  transaction<T>(operation: () => T): T;
  queryOne(sql: string, ...params: readonly (string | number | null)[]): Record<string, unknown> | null;
  execute(sql: string, ...params: readonly (string | number | null)[]): void;
}, now: () => Date = () => new Date()): LaunchTicketStore {
  return {
    consume(jti, expiresAt) {
      if (!/^[A-Za-z0-9._~-]{16,160}$/u.test(jti) || !Number.isFinite(expiresAt.getTime())) return false;
      return database.transaction(() => {
        database.execute("DELETE FROM gateway_management_launch_tickets WHERE expires_at <= ?", now().toISOString());
        const existing = database.queryOne(
          "SELECT jti FROM gateway_management_launch_tickets WHERE jti = ?",
          jti,
        );
        if (existing) return false;
        database.execute(`
          INSERT INTO gateway_management_launch_tickets (jti, expires_at, consumed_at)
          VALUES (?, ?, ?)
        `, jti, expiresAt.toISOString(), now().toISOString());
        return true;
      });
    },
  };
}

function parseClaims(value: unknown): LaunchGrantClaims {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid");
  return value as LaunchGrantClaims;
}

function validateClaims(claims: LaunchGrantClaims, action: "issue" | "consume", clock: Date): void {
  if (!/^[A-Za-z0-9._~-]{16,160}$/u.test(claims.jti)) throw new Error("launch ticket jti is invalid");
  if (claims.version !== 1 || claims.audience !== "gateway") throw new Error("launch ticket audience is invalid");
  if (!LAUNCH_PURPOSES.includes(claims.purpose)) throw new Error("launch ticket purpose is invalid");
  for (const value of [claims.userId, claims.companyId, claims.haGroupId, claims.nodeId]) {
    if (typeof value !== "string" || !value.trim() || value.length > 191) {
      throw new Error("launch ticket scope is invalid");
    }
  }
  normalizeLaunchPath(claims.path);
  const issuedAt = Date.parse(claims.issuedAt);
  const expiresAt = Date.parse(claims.expiresAt);
  if (!Number.isFinite(issuedAt) || !Number.isFinite(expiresAt) || expiresAt <= issuedAt) {
    throw new Error("launch ticket timestamps are invalid");
  }
  if (expiresAt - issuedAt > MAX_LIFETIME_MS) {
    throw new Error("launch ticket lifetime must not exceed 60 seconds");
  }
  if (action === "consume" && issuedAt > clock.getTime() + CLOCK_SKEW_MS) {
    throw new Error("launch ticket issue time is in the future");
  }
  if (claims.issuedAt !== new Date(issuedAt).toISOString()
    || claims.expiresAt !== new Date(expiresAt).toISOString()) {
    throw new Error("launch ticket timestamps must use UTC ISO format");
  }
}

function invalid(): LaunchTicketConsumption {
  return { ok: false, code: "launch_ticket_invalid" };
}
