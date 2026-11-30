import { z } from "zod";

import { resolveGatewayLaunchSigningKey } from "@/lib/local-gateway/launch-signing-key";

export const runtime = "nodejs";

const responseSchema = z.object({
  version: z.literal(1),
  algorithm: z.literal("Ed25519"),
  keyId: z.string().min(1).max(191),
  publicKeyJwk: z.object({
    kty: z.literal("OKP"),
    crv: z.literal("Ed25519"),
    x: z.string().min(1).max(256),
  }).strict(),
}).strict();

export async function GET(): Promise<Response> {
  try {
    const key = resolveGatewayLaunchSigningKey();
    const payload = responseSchema.parse({
      version: 1,
      algorithm: "Ed25519",
      keyId: key.keyId,
      publicKeyJwk: key.publicKeyJwk,
    });
    return Response.json(payload, {
      headers: {
        "cache-control": "public, max-age=300, stale-while-revalidate=600",
        "content-security-policy": "default-src 'none'",
        "x-content-type-options": "nosniff",
      },
    });
  } catch {
    return Response.json({
      errorCode: "gateway_management_key_unavailable",
      message: "网关管理签名密钥尚未配置。",
    }, {
      status: 503,
      headers: { "cache-control": "no-store" },
    });
  }
}
