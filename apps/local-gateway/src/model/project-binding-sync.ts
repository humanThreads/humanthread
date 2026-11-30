import type { KeyObject } from "node:crypto";

import { z } from "zod";

import type { GatewayDatabase } from "../persistence/sqlite";
import { sendGatewaySignedRequest } from "../platform/signed-request";

const referenceSchema = z.string().trim().min(1).max(191);
const credentialRequirementSchema = z.object({
  name: z.string().trim().min(1).max(191).regex(/^[A-Z][A-Z0-9_]*$/u),
  purpose: z.enum(["database", "git", "license", "mcp", "other"]),
  executionTargets: z.array(z.enum(["local_agent", "worker"]))
    .min(1)
    .max(2)
    .refine((targets) => new Set(targets).size === targets.length),
  status: z.enum(["configured", "missing", "rotation_required", "revoked"]),
  revision: z.number().int().positive(),
  sourceType: z.enum(["humanthread", "nacos", "project_file", "process"]),
  reference: z.string().trim().min(1).max(1_024),
}).strict();
const projectBindingSchema = z.object({
  projectId: referenceSchema,
  name: referenceSchema,
  configVersion: z.number().int().positive(),
  credentialRequirements: z.array(credentialRequirementSchema).max(200).default([]),
}).strict();
const responseSchema = z.object({
  ok: z.literal(true),
  result: z.array(projectBindingSchema).max(10_000),
}).strict();

export type PlatformProjectBindingFetchResult =
  | {
      ok: true;
      projects: Array<z.infer<typeof projectBindingSchema>>;
    }
  | {
      ok: false;
      code: "platform_unreachable" | "platform_rejected" | "platform_response_invalid";
      projects: [];
    };

export async function fetchGatewayProjectBindings(input: {
  platformUrl: string;
  companyId: string;
  haGroupId: string;
  gatewayId: string;
  database: GatewayDatabase;
  privateKey: KeyObject;
  fetch?: typeof fetch;
  now?: () => Date;
  nonce?: () => string;
}): Promise<PlatformProjectBindingFetchResult> {
  const url = new URL("/api/gateway/project-bindings", input.platformUrl);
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

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return failure("platform_response_invalid");
  }
  const parsed = responseSchema.safeParse(payload);
  if (!parsed.success) return failure("platform_response_invalid");
  return { ok: true, projects: parsed.data.result };
}

export async function syncProjectBindings(input: {
  database: GatewayDatabase;
  platformUrl: string | null;
  companyId: string;
  haGroupId: string;
  gatewayId: string;
  privateKey: KeyObject | null;
  replace(projects: Array<z.infer<typeof projectBindingSchema>>): Promise<void>;
  fetch?: typeof fetch;
  now?: () => Date;
  nonce?: () => string;
}): Promise<{ synced: boolean; count: number; code?: string }> {
  if (!input.platformUrl || !input.privateKey) {
    return { synced: false, count: 0, code: "gateway_project_sync_not_configured" };
  }
  const result = await fetchGatewayProjectBindings({
    platformUrl: input.platformUrl,
    companyId: input.companyId,
    haGroupId: input.haGroupId,
    gatewayId: input.gatewayId,
    database: input.database,
    privateKey: input.privateKey,
    ...(input.fetch ? { fetch: input.fetch } : {}),
    ...(input.now ? { now: input.now } : {}),
    ...(input.nonce ? { nonce: input.nonce } : {}),
  });
  if (!result.ok) return { synced: false, count: 0, code: result.code };
  await input.replace(result.projects);
  return { synced: true, count: result.projects.length };
}

function failure(
  code: "platform_unreachable" | "platform_rejected" | "platform_response_invalid",
): PlatformProjectBindingFetchResult {
  return { ok: false, code, projects: [] };
}
