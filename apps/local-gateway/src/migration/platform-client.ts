import { createHash, type KeyObject } from "node:crypto";

import { z } from "zod";

import type { GatewayDatabase } from "../persistence/sqlite";
import { reserveGatewaySequence } from "../platform/sequence";
import { sendGatewaySignedRequest } from "../platform/signed-request";
import {
  gatewayMigrationPackageSchema,
  gatewayMigrationReceiptSchema,
  type GatewayMigrationPackage,
  type GatewayMigrationReceipt,
} from "./contract";
import {
  receiveMigrationPackage,
  type MigrationReceiverDependencies,
  type MigrationReceiverScope,
} from "./receiver";

const exchangeResponseSchema = z.object({
  ok: z.literal(true),
  result: z.object({
    packages: z.array(gatewayMigrationPackageSchema).max(1_000),
  }).strict(),
}).strict();

export type GatewayMigrationPullResult =
  | { ok: true; applied: number; failed: number }
  | {
      ok: false;
      code:
        | "platform_unreachable"
        | "platform_rejected"
        | "platform_response_invalid"
        | "gateway_migration_failed";
      applied: number;
      failed: number;
    };

function digest(parts: readonly string[]): string {
  return createHash("md5").update(parts.join("\0")).digest("hex");
}

/**
 * Pulls pending migration packages over the signed gateway channel, persists
 * them through the receiver and returns a secret-free receipt. Values only
 * exist in memory between the signed response and the local encryption step.
 */
export async function pullGatewayMigrationPackages(input: {
  platformUrl: string;
  companyId: string;
  gatewayId: string;
  database: GatewayDatabase;
  privateKey: KeyObject;
  receiver: MigrationReceiverDependencies;
  scope: MigrationReceiverScope;
  fetch?: typeof fetch;
  now?: () => Date;
  nonce?: () => string;
  receive?: (
    pkg: GatewayMigrationPackage,
    dependencies: MigrationReceiverDependencies,
    scope: MigrationReceiverScope,
  ) => Promise<GatewayMigrationReceipt>;
}): Promise<GatewayMigrationPullResult> {
  const url = new URL("/api/gateway/migration-exchange", input.platformUrl);
  url.searchParams.set("companyId", input.companyId);
  let response: Response;
  try {
    response = await sendGatewaySignedRequest({
      database: input.database,
      url,
      method: "GET",
      body: "",
      gatewayId: input.gatewayId,
      privateKey: input.privateKey,
      ...(input.fetch ? { fetch: input.fetch } : {}),
      ...(input.now ? { now: input.now } : {}),
      ...(input.nonce ? { nonce: input.nonce } : {}),
    });
  } catch {
    return { ok: false, code: "platform_unreachable", applied: 0, failed: 0 };
  }
  if (!response.ok) return { ok: false, code: "platform_rejected", applied: 0, failed: 0 };
  const parsed = exchangeResponseSchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) return { ok: false, code: "platform_response_invalid", applied: 0, failed: 0 };

  const receive = input.receive ?? receiveMigrationPackage;
  let applied = 0;
  let failed = 0;
  for (const pkg of parsed.data.result.packages) {
    let receipt: GatewayMigrationReceipt;
    try {
      receipt = await receive(pkg, input.receiver, input.scope);
    } catch {
      failed += 1;
      continue;
    }
    const sequence = await reserveGatewaySequence(input.database);
    const now = (input.now ?? (() => new Date()))().toISOString();
    const body = JSON.stringify({
      companyId: input.companyId,
      event: {
        id: digest(["gateway-migration-receipt-event", pkg.batchId, input.gatewayId]),
        sequence,
        idempotencyKey: digest(["gateway-migration-receipt", pkg.batchId, input.gatewayId]),
        occurredAt: now,
      },
      receipt,
    });
    const receiptUrl = new URL("/api/gateway/migration-receipt", input.platformUrl);
    let ack: Response;
    try {
      ack = await sendGatewaySignedRequest({
        database: input.database,
        url: receiptUrl,
        method: "POST",
        body,
        gatewayId: input.gatewayId,
        privateKey: input.privateKey,
        ...(input.fetch ? { fetch: input.fetch } : {}),
        ...(input.now ? { now: input.now } : {}),
        ...(input.nonce ? { nonce: input.nonce } : {}),
      });
    } catch {
      failed += 1;
      continue;
    }
    if (!ack.ok) {
      failed += 1;
      continue;
    }
    applied += 1;
  }
  return { ok: true, applied, failed };
}

/** Re-reads a verified receipt from local storage after restart. */
export { verifyMigrationReceipt } from "./receiver";
export { gatewayMigrationReceiptSchema };
