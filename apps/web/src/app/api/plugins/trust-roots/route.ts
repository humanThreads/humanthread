import { listPluginTrustRoots, registerPluginTrustRoot } from "@humanthread/db";
import { z } from "zod";

import {
  pluginCommandFailure,
  pluginCommandSuccess,
  resolvePluginCompanyRole,
} from "@/lib/plugins/plugin-installation-http";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

const companyId = z.string().trim().min(1).max(64);
const publicKeySchema = z.object({
  kty: z.literal("OKP"),
  crv: z.literal("Ed25519"),
  x: z.string().min(1).max(256),
}).strict();
const createTrustRootSchema = z.object({
  companyId,
  publisherId: z.string().trim().min(1).max(128),
  publicKeyJwk: publicKeySchema,
  notBefore: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
}).strict();

export async function GET(request: Request): Promise<Response> {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const id = companyId.parse(new URL(request.url).searchParams.get("companyId"));
    const role = await resolvePluginCompanyRole({ userId: actor.userId, companyId: id });
    if (!role) throw Object.assign(new Error("Company plugin access is required"), { code: "authorization_denied" });
    return pluginCommandSuccess(await listPluginTrustRoots({ companyId: id }));
  } catch (error) {
    return pluginCommandFailure(error);
  }
}

export async function POST(request: Request): Promise<Response> {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const input = createTrustRootSchema.parse(await request.json());
    const role = await resolvePluginCompanyRole({ userId: actor.userId, companyId: input.companyId });
    if (role !== "owner" && role !== "admin") {
      throw Object.assign(new Error("Company plugin management is required"), { code: "plugin_installation_unauthorized" });
    }
    return pluginCommandSuccess(await registerPluginTrustRoot({
      ...input,
      actorUserId: actor.userId,
      actorRole: role,
      notBefore: new Date(input.notBefore),
      expiresAt: new Date(input.expiresAt),
      now: new Date(),
    }), 201);
  } catch (error) {
    return pluginCommandFailure(error);
  }
}
