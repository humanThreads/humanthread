import { randomBytes, type KeyObject } from "node:crypto";

import {
  LAUNCH_PURPOSES,
  attestLaunchTicket,
  consumeLaunchTicket,
  issueLaunchGrant,
  normalizeLaunchPath,
  type LaunchGrantClaims,
  type LaunchPurpose,
  type LaunchTicketConsumption,
  type LaunchTicketStore,
} from "../settings/launch-ticket";

export const PROXY_PURPOSES = LAUNCH_PURPOSES;
export type ProxyPurpose = LaunchPurpose;

/**
 * A launch ticket names one purpose; the HTTP method is part of the scope even
 * though it is not carried inside the signed claims. The gateway re-derives
 * this policy from the tenant-scoped purpose, so a ticket minted for a page
 * read cannot be replayed as an upload or an administrative mutation.
 */
export const PROXY_PURPOSE_METHODS: Record<ProxyPurpose, readonly string[]> = {
  admin: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
  cli: ["GET", "POST"],
  tui: ["GET", "POST"],
  html: ["GET", "HEAD"],
  upload: ["POST", "PUT", "PATCH"],
  download: ["GET", "HEAD"],
  callback: ["POST"],
};

export function isProxyPurpose(value: string): value is ProxyPurpose {
  return (PROXY_PURPOSES as readonly string[]).includes(value);
}

export function isProxyMethodAllowed(purpose: ProxyPurpose, method: string): boolean {
  return PROXY_PURPOSE_METHODS[purpose].includes(method);
}

function proxyPathError(): Error & { code: string } {
  return Object.assign(new Error("Proxy path is invalid"), { code: "proxy_path_invalid" });
}

/**
 * Only safe relative paths may enter a proxy ticket. The gateway re-validates
 * the same shape on consumption, so a compromised platform cannot widen it.
 */
export function assertSafeProxyPath(value: string): string {
  try {
    return normalizeLaunchPath(value);
  } catch {
    throw proxyPathError();
  }
}

export interface ProxyTicketInput {
  userId: string;
  companyId: string;
  haGroupId: string;
  nodeId: string;
  purpose: ProxyPurpose;
  path: string;
  issuedAt: string;
  expiresAt: string;
  jti?: string;
}

export function issueProxyTicket(
  input: ProxyTicketInput,
  platformPrivateKey: KeyObject,
): { grant: string; claims: LaunchGrantClaims } {
  const claims: LaunchGrantClaims = {
    version: 1,
    jti: input.jti ?? randomBytes(24).toString("base64url"),
    audience: "gateway",
    userId: input.userId,
    companyId: input.companyId,
    haGroupId: input.haGroupId,
    nodeId: input.nodeId,
    purpose: input.purpose,
    path: assertSafeProxyPath(input.path),
    issuedAt: input.issuedAt,
    expiresAt: input.expiresAt,
  };
  return { grant: issueLaunchGrant(claims, platformPrivateKey), claims };
}

/**
 * The gateway only ever sees a platform-signed grant and adds its own
 * attestation before consuming. Keeping this separate mirrors the existing
 * administrator entry so a platform proxy ticket cannot skip attestation.
 */
export function attestProxyTicket(grant: string, gatewayPrivateKey: KeyObject): string {
  return attestLaunchTicket(grant, gatewayPrivateKey);
}

export function consumeProxyTicket(input: {
  ticket: string;
  platformPublicKey: KeyObject;
  gatewayPublicKey: KeyObject;
  store: LaunchTicketStore;
  companyId: string;
  haGroupId: string;
  nodeId: string;
  userId?: string;
  purpose: ProxyPurpose;
  method: string;
  path: string;
  now: Date;
  clock?: () => Date;
}): LaunchTicketConsumption {
  return consumeLaunchTicket({
    ticket: input.ticket,
    platformPublicKey: input.platformPublicKey,
    gatewayPublicKey: input.gatewayPublicKey,
    store: input.store,
    companyId: input.companyId,
    haGroupId: input.haGroupId,
    nodeId: input.nodeId,
    purpose: input.purpose,
    ...(input.userId === undefined ? {} : { userId: input.userId }),
    method: input.method,
    allowedMethods: PROXY_PURPOSE_METHODS[input.purpose],
    path: input.path,
    now: input.now,
    ...(input.clock === undefined ? {} : { clock: input.clock }),
  });
}
