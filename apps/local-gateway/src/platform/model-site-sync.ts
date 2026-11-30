import type { KeyObject } from "node:crypto";

import { z } from "zod";

import type { GatewayDatabase } from "../persistence/sqlite";
import { sendGatewaySignedRequest } from "./signed-request";

const siteSchema = z.object({
  siteId: z.string().regex(/^[a-f0-9]{32}$/u),
  scopeRef: z.string().regex(/^[a-f0-9]{32}$/u),
  name: z.string().trim().min(1).max(191),
  provider: z.string().trim().min(1).max(64),
  protocol: z.enum(["openai_responses", "anthropic_messages"]),
  health: z.enum(["healthy", "degraded", "unavailable", "unknown"]),
  models: z.array(z.string().trim().min(1).max(191)).min(1).max(1_000),
  configVersion: z.number().int().positive(),
}).strict();
const responseSchema = z.object({
  ok: z.literal(true),
  result: z.array(siteSchema).max(1_000),
}).strict();

export type GatewayModelSiteInventory = z.infer<typeof siteSchema>;
export type GatewayModelSiteFetchResult =
  | { ok: true; sites: GatewayModelSiteInventory[] }
  | {
      ok: false;
      code: "platform_unreachable" | "platform_rejected" | "platform_response_invalid";
      sites: [];
    };

export async function fetchGatewayModelSites(input: {
  platformUrl: string;
  companyId: string;
  gatewayId: string;
  database: GatewayDatabase;
  privateKey: KeyObject;
  fetch?: typeof fetch;
  now?: () => Date;
  nonce?: () => string;
}): Promise<GatewayModelSiteFetchResult> {
  const url = new URL("/api/gateway/model-sites", input.platformUrl);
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
    return failure("platform_unreachable");
  }
  if (!response.ok) return failure("platform_rejected");
  const payload = await response.json().catch(() => null);
  const parsed = responseSchema.safeParse(payload);
  if (!parsed.success) return failure("platform_response_invalid");
  return { ok: true, sites: parsed.data.result };
}

function failure(
  code: "platform_unreachable" | "platform_rejected" | "platform_response_invalid",
): GatewayModelSiteFetchResult {
  return { ok: false, code, sites: [] };
}
