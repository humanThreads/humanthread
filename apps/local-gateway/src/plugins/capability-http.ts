import { z } from "zod";

import {
  brokerPluginCapability,
  type PluginCapabilityDependencies,
} from "./capability-broker";

const bodySchema = z.object({
  capability: z.literal("credential.use"),
  credential: z.string().trim().min(1).max(191),
  request: z.record(z.string(), z.unknown()),
}).strict();

export interface CapabilityWorkerIdentity {
  workerSessionId: string;
  attemptId: string;
  taskId: string;
  projectId: string;
  slotId: string;
}

export interface TrustedPluginScope {
  pluginId: string;
  taskId?: string;
  grantedCredentials: readonly string[];
  declaredCredentials?: readonly string[];
  credentialScopes: readonly {
    name: string;
    purpose: "database" | "git" | "license" | "mcp" | "other";
  }[];
}

export interface CapabilityHttpDependencies {
  authenticateWorker(authorization: string | null): Promise<CapabilityWorkerIdentity | null>;
  resolvePluginScope(worker: CapabilityWorkerIdentity): Promise<TrustedPluginScope | null>;
  getCredential?(input: {
    worker: CapabilityWorkerIdentity;
    credential: string;
  }): Promise<{
    value: string;
    version: number;
    purpose: "database" | "git" | "license" | "mcp" | "other";
  } | null>;
  auditBroker?(input: {
    worker: CapabilityWorkerIdentity;
    credential: string;
    version: number;
  }): Promise<void>;
  broker: PluginCapabilityDependencies;
}

export async function handleCapabilityRequest(
  request: Request,
  dependencies: CapabilityHttpDependencies,
): Promise<Response> {
  if (request.method !== "POST") return error(405, "method_not_allowed");
  const authorization = request.headers.get("authorization");
  const worker = await dependencies.authenticateWorker(authorization);
  if (!worker) return error(401, "gateway_worker_unauthorized");
  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return error(400, "gateway_capability_request_invalid");
  }
  const parsed = bodySchema.safeParse(rawBody);
  if (!parsed.success) return error(400, "gateway_capability_request_invalid");
  const scope = await dependencies.resolvePluginScope(worker);
  if (!scope) return error(401, "gateway_worker_unauthorized");
  if (scope.taskId && scope.taskId !== worker.taskId) return error(403, "plugin_credential_forbidden");
  if (!scope.grantedCredentials.includes(parsed.data.credential)) {
    return error(403, "plugin_credential_forbidden");
  }
  if (scope.declaredCredentials && !scope.declaredCredentials.includes(parsed.data.credential)) {
    return error(403, "plugin_credential_scope_mismatch");
  }
  const trustedPurpose = scope.credentialScopes.find(
    (candidate) => candidate.name === parsed.data.credential,
  )?.purpose;
  if (!trustedPurpose) return error(403, "plugin_credential_scope_mismatch");
  try {
    const credential = dependencies.getCredential
      ? await dependencies.getCredential({ worker, credential: parsed.data.credential })
      : null;
    if (!credential) return error(403, "plugin_credential_forbidden");
    if (credential.purpose !== trustedPurpose) return error(403, "plugin_credential_scope_mismatch");
    const result = await brokerPluginCapability({
      pluginId: scope.pluginId,
      taskId: worker.taskId,
      capability: parsed.data.capability,
      credential: parsed.data.credential,
      request: parsed.data.request,
      inheritedEnvironment: {},
    }, {
      ...dependencies.broker,
      grantedCredentials: scope.grantedCredentials,
      ...(scope.declaredCredentials === undefined ? {} : { declaredCredentials: scope.declaredCredentials }),
      beforeInvoke: async () => {
        if (dependencies.auditBroker) {
          await dependencies.auditBroker({
            worker,
            credential: parsed.data.credential,
            version: credential.version,
          });
        }
      },
      invoke: async (input) => dependencies.broker.invoke({
        ...input,
        credentialValue: credential.value,
      }),
    });
    if (result.ok) {
      return Response.json({ ok: true, result: result.result }, {
        headers: { "cache-control": "no-store" },
      });
    }
    return error(403, result.code);
  } catch (caught) {
    if (caught instanceof Error && caught.message === "executor_not_configured") {
      return error(503, "executor_not_configured");
    }
    return error(403, "plugin_credential_forbidden");
  }
}

function error(status: number, code: string): Response {
  return Response.json({ ok: false, error: code }, {
    status,
    headers: { "cache-control": "no-store" },
  });
}
