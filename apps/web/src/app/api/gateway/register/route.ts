import { z } from "zod";

import { registerGateway } from "@humanthread/db";

import { gatewayErrorResponse } from "../../../../lib/local-gateway/route-support";

export const runtime = "nodejs";

const registrationSchema = z.object({
  installationId: z.string().trim().min(1).max(191),
  companyId: z.string().trim().min(1).max(64),
  haGroupId: z.string().regex(/^[a-f0-9]{32}$/u),
  publicKey: z.string().trim().min(1).max(16_384),
  fingerprint: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
  endpoint: z.url().max(1_024),
  role: z.enum(["leader", "standby"]),
  epoch: z.number().int().positive(),
  endpointHints: z.array(z.url().max(1_024)).max(16).default([]),
  agentVersion: z.string().trim().min(1).max(64).optional(),
  imageDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/u).optional(),
}).strict();

export async function POST(request: Request): Promise<Response> {
  const bindingToken = request.headers.get("x-gateway-binding-token")?.trim();
  if (!bindingToken) {
    return gatewayErrorResponse("gateway_authentication_required", "Gateway binding token is required");
  }
  try {
    const input = registrationSchema.parse(await request.json());
    const result = await registerGateway({
      bindingToken, installationId: input.installationId, companyId: input.companyId,
      haGroupId: input.haGroupId, publicKey: input.publicKey, fingerprint: input.fingerprint,
      endpoint: input.endpoint, role: input.role, epoch: input.epoch,
      endpointHints: input.endpointHints,
      ...(input.agentVersion ? { agentVersion: input.agentVersion } : {}),
      ...(input.imageDigest ? { imageDigest: input.imageDigest } : {}),
    });
    if ("code" in result) {
      return gatewayErrorResponse(result.code, "Gateway registration was rejected");
    }
    return Response.json({ ok: true, result });
  } catch (error) {
    if (error instanceof z.ZodError || error instanceof SyntaxError) {
      return gatewayErrorResponse("validation_failed", "Gateway registration request is invalid");
    }
    if (error && typeof error === "object" && "code" in error && typeof error.code === "string") {
      return gatewayErrorResponse(error.code, "Gateway registration was rejected");
    }
    console.error("Gateway registration failed unexpectedly", error);
    return gatewayErrorResponse("internal_error", "Gateway registration failed");
  }
}
