import { createPublicKey, verify } from "node:crypto";

import {
  gatewayRequestBodyDigest as sharedGatewayRequestBodyDigest,
  gatewayRequestSigningMessage as sharedGatewayRequestSigningMessage,
} from "@humanthread/shared";

const bodyDigestSchema = /^sha256:[a-f0-9]{64}$/u;
const requestTargetSchema = /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/?-]*$/u;
const nonceSchema = /^[A-Za-z0-9._~-]{16,128}$/u;
const TIMESTAMP_WINDOW_MS = 5 * 60 * 1_000;

export type GatewayRequestFailureCode =
  | "invalid_signature"
  | "stale_timestamp"
  | "replayed_nonce"
  | "sequence_not_monotonic";

export type GatewayRequestVerificationResult =
  | { ok: true; nextSequence: number }
  | { ok: false; code: GatewayRequestFailureCode };

export interface GatewayNonceStore {
  /** Atomically returns false when this nonce was already consumed. */
  consume(nonce: string, expiresAt: Date): Promise<boolean>;
}

export interface VerifyGatewayRequestInput {
  publicKey: string;
  method: string;
  path: string;
  bodyDigest: string;
  timestamp: string;
  nonce: string;
  sequence: number;
  signature: string;
  lastSequence: number;
  nonceStore: GatewayNonceStore;
  now?: Date;
}

interface CanonicalRequest {
  method: string;
  path: string;
  bodyDigest: string;
  timestamp: string;
  nonce: string;
  sequence: number;
}

export function gatewayRequestBodyDigest(body: string | Uint8Array): string {
  return sharedGatewayRequestBodyDigest(body);
}

export function gatewayRequestSigningMessage(input: CanonicalRequest): string {
  return sharedGatewayRequestSigningMessage(input);
}

export async function verifyGatewayRequest(
  input: VerifyGatewayRequestInput,
): Promise<GatewayRequestVerificationResult> {
  const method = input.method.trim().toUpperCase();
  const requestTarget = input.path.trim();
  const bodyDigest = input.bodyDigest.trim();
  const nonce = input.nonce.trim();
  const timestamp = input.timestamp.trim();
  const now = input.now ?? new Date();

  if (
    !/^[A-Z]{3,16}$/u.test(method)
    || !requestTargetSchema.test(requestTarget)
    || requestTarget.includes("..")
    || !bodyDigestSchema.test(bodyDigest)
    || !nonceSchema.test(nonce)
    || !Number.isSafeInteger(input.sequence)
    || input.sequence <= 0
    || !Number.isSafeInteger(input.lastSequence)
    || input.lastSequence < 0
    || Number.isNaN(now.getTime())
  ) {
    return failure("invalid_signature");
  }

  if (input.sequence <= input.lastSequence) {
    return failure("sequence_not_monotonic");
  }

  const requestTime = Date.parse(timestamp);
  if (
    !Number.isFinite(requestTime)
    || Math.abs(now.getTime() - requestTime) > TIMESTAMP_WINDOW_MS
  ) {
    return failure("stale_timestamp");
  }

  let signature: Buffer;
  let publicKey: ReturnType<typeof createPublicKey>;
  try {
    signature = Buffer.from(input.signature.trim(), "base64url");
    if (signature.length === 0) return failure("invalid_signature");
    publicKey = createPublicKey(input.publicKey);
  } catch {
    return failure("invalid_signature");
  }

  let signatureValid = false;
  try {
    signatureValid = verify(
      null,
      Buffer.from(gatewayRequestSigningMessage({
        method,
        path: requestTarget,
        bodyDigest,
        timestamp,
        nonce,
        sequence: input.sequence,
      }), "utf8"),
      publicKey,
      signature,
    );
  } catch {
    signatureValid = false;
  }
  if (!signatureValid) return failure("invalid_signature");

  try {
    const consumed = await input.nonceStore.consume(
      nonce,
      new Date(requestTime + TIMESTAMP_WINDOW_MS),
    );
    if (!consumed) return failure("replayed_nonce");
  } catch {
    return failure("invalid_signature");
  }

  return { ok: true, nextSequence: input.sequence };
}

function failure(code: GatewayRequestFailureCode): GatewayRequestVerificationResult {
  return { ok: false, code };
}
