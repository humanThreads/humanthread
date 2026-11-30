import { createHash } from "node:crypto";

import { prisma } from "@humanthread/db";

import { gatewayRequestBodyDigest, verifyGatewayRequest } from "./device-auth";

type PlatformAuthErrorCode =
  | "gateway_authentication_required"
  | "gateway_company_mismatch"
  | "gateway_not_found"
  | "invalid_signature"
  | "replayed_nonce"
  | "sequence_not_monotonic"
  | "stale_timestamp";

type GatewayNodeRow = {
  id: string;
  haGroupId: string;
  companyDigest: string;
  publicKey: string;
  status: string;
  lastSequence: number;
};

interface PlatformAuthTx {
  gatewayNode: {
    findUnique(args: unknown): Promise<GatewayNodeRow | null>;
    updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
  };
  gatewayRequestNonce: {
    create(args: { data: Record<string, unknown> }): Promise<unknown>;
  };
}

interface PlatformAuthDb {
  $transaction<T>(callback: (tx: PlatformAuthTx) => Promise<T>): Promise<T>;
}

const TRANSACTION_ATTEMPTS = 2;

export interface PlatformGatewayAuthDependencies {
  db: PlatformAuthDb;
  now: () => Date;
  companyDigest: (companyId: string) => string;
}

export function platformGatewayCompanyDigest(companyId: string): string {
  return createHash("md5")
    .update(["gateway-company", companyId.trim()].join("\0"))
    .digest("hex");
}

export type PlatformGatewayAuthResult =
  | {
      ok: true;
      gatewayId: string;
      haGroupId: string;
      companyDigest: string;
      sequence: number;
    }
  | { ok: false; code: PlatformAuthErrorCode };

const DEFAULT_DEPENDENCIES: PlatformGatewayAuthDependencies = {
  db: prisma as unknown as PlatformAuthDb,
  now: () => new Date(),
  companyDigest: platformGatewayCompanyDigest,
};

export async function authenticateGatewayPlatformRequest(
  input: {
    request: Request;
    body: string;
    companyId?: string;
  },
  overrides?: Partial<PlatformGatewayAuthDependencies>,
): Promise<PlatformGatewayAuthResult> {
  const deps = { ...DEFAULT_DEPENDENCIES, ...(overrides ?? {}) };
  const gatewayId = input.request.headers.get("x-gateway-id")?.trim() ?? "";
  const timestamp = input.request.headers.get("x-gateway-timestamp")?.trim() ?? "";
  const nonce = input.request.headers.get("x-gateway-nonce")?.trim() ?? "";
  const sequenceText = input.request.headers.get("x-gateway-sequence")?.trim() ?? "";
  const signature = input.request.headers.get("x-gateway-signature")?.trim() ?? "";
  if (!/^[a-f0-9]{32}$/u.test(gatewayId) || !/^\d+$/u.test(sequenceText) || !signature) {
    return { ok: false, code: "gateway_authentication_required" };
  }
  const sequence = Number(sequenceText);
  if (!Number.isSafeInteger(sequence) || sequence < 1) {
    return { ok: false, code: "invalid_signature" };
  }
  const now = deps.now();
  for (let attempt = 0; attempt < TRANSACTION_ATTEMPTS; attempt += 1) {
    try {
      return await deps.db.$transaction(async (tx) => {
        const node = await tx.gatewayNode.findUnique({ where: { id: gatewayId } });
        if (!node || node.status === "revoked") return { ok: false as const, code: "gateway_not_found" as const };
        if (input.companyId !== undefined && node.companyDigest !== deps.companyDigest(input.companyId)) {
          return { ok: false as const, code: "gateway_company_mismatch" as const };
        }
        const nonceHash = createHash("sha256").update(`${gatewayId}\0${nonce}`).digest("hex");
        const verification = await verifyGatewayRequest({
          publicKey: node.publicKey,
          method: input.request.method,
          path: `${new URL(input.request.url).pathname}${new URL(input.request.url).search}`,
          bodyDigest: gatewayRequestBodyDigest(input.body),
          timestamp,
          nonce,
          sequence,
          signature,
          lastSequence: node.lastSequence,
          now,
          nonceStore: {
            consume: async (candidateNonce, expiresAt) => {
              if (candidateNonce !== nonce) return false;
              try {
                await tx.gatewayRequestNonce.create({
                  data: {
                    id: createHash("md5").update(["gateway-nonce", gatewayId, nonceHash].join("\0")).digest("hex"),
                    gatewayId,
                    nonceHash,
                    expiresAt,
                    createdAt: now,
                  },
                });
                return true;
              } catch (error) {
                return !isUniqueConstraint(error);
              }
            },
          },
        });
        if (!verification.ok) return verification;
        const advanced = await tx.gatewayNode.updateMany({
          where: { id: gatewayId, lastSequence: node.lastSequence },
          data: { lastSequence: sequence, lastSeenAt: now, updatedAt: now },
        });
        if (advanced.count !== 1) return { ok: false as const, code: "sequence_not_monotonic" as const };
        return {
          ok: true as const,
          gatewayId,
          haGroupId: node.haGroupId,
          companyDigest: node.companyDigest,
          sequence,
        };
      });
    } catch (error) {
      if (attempt + 1 === TRANSACTION_ATTEMPTS || !isSerializationConflict(error)) throw error;
    }
  }
  throw new Error("gateway_authentication_transaction_attempts_exhausted");
}

function isUniqueConstraint(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "P2002");
}

function isSerializationConflict(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "P2034");
}
