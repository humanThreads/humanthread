import { z } from "zod";

const capabilityRequestSchema = z.object({
  pluginId: z.string().trim().min(1).max(255),
  taskId: z.string().trim().min(1).max(191),
  capability: z.literal("credential.use"),
  credential: z.string().trim().min(1).max(191),
  request: z.record(z.string(), z.unknown()),
  inheritedEnvironment: z.record(z.string(), z.string()).default({}),
}).strict();

export type PluginCapabilityRequest = z.input<typeof capabilityRequestSchema>;

export interface PluginCapabilityDependencies {
  grantedCredentials: readonly string[];
  declaredCredentials?: readonly string[];
  beforeInvoke?(): Promise<void>;
  invoke(input: {
    pluginId: string;
    taskId: string;
    credential: string;
    credentialValue?: string;
    request: Record<string, unknown>;
  }): Promise<unknown>;
}

export async function brokerPluginCapability(
  rawRequest: PluginCapabilityRequest,
  dependencies: PluginCapabilityDependencies,
): Promise<
  | { ok: true; result: unknown }
  | { ok: false; code: "plugin_environment_forbidden" | "plugin_network_forbidden" | "plugin_credential_forbidden" | "plugin_credential_scope_mismatch" }
> {
  const request = capabilityRequestSchema.parse(rawRequest);
  if (Object.keys(request.inheritedEnvironment).length > 0) {
    return { ok: false, code: "plugin_environment_forbidden" };
  }
  if (containsNetworkRequest(request.request)) {
    return { ok: false, code: "plugin_network_forbidden" };
  }
  if (!dependencies.grantedCredentials.includes(request.credential)) {
    return { ok: false, code: "plugin_credential_forbidden" };
  }
  if (dependencies.declaredCredentials && !dependencies.declaredCredentials.includes(request.credential)) {
    return { ok: false, code: "plugin_credential_scope_mismatch" };
  }
  await dependencies.beforeInvoke?.();
  const result = await dependencies.invoke({
    pluginId: request.pluginId,
    taskId: request.taskId,
    credential: request.credential,
    request: request.request,
  });
  return { ok: true, result: redactCredentialResult(result) };
}

function containsNetworkRequest(value: Record<string, unknown>): boolean {
  const operation = typeof value.operation === "string" ? value.operation.toLowerCase() : "";
  return operation.startsWith("http.")
    || operation.startsWith("network.")
    || Object.keys(value).some((key) => /^(?:url|uri|host|endpoint|socket)$/iu.test(key));
}

function redactCredentialResult(value: unknown): unknown {
  if (typeof value === "string") return "[credential-brokered]";
  if (Array.isArray(value)) return value.map(redactCredentialResult);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, nested]) => [
    key,
    /(?:credential|password|secret|token|value|environment)/iu.test(key)
      ? "[credential-brokered]"
      : redactCredentialResult(nested),
  ]));
}
