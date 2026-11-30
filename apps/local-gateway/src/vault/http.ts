import { z } from "zod";

import type { CredentialGrant } from "./grants";

const bodySchema = z.object({
  credentials: z.array(z.object({
    name: z.string().trim().min(1).max(191),
    purpose: z.enum(["database", "git", "license", "mcp", "other"]),
    version: z.number().int().positive(),
  }).strict()).min(1).max(128),
}).strict();

export interface WorkerSessionIdentity {
  workerSessionId: string;
  attemptId: string;
}

export interface CredentialSessionIdentity extends WorkerSessionIdentity {
  taskId: string;
  projectId: string;
  slotId: string;
}

export interface CredentialHttpDependencies {
  authenticateWorker(authorization: string | null): Promise<CredentialSessionIdentity | null>;
  requestCredentialGrant(input: CredentialSessionIdentity & z.infer<typeof bodySchema>): Promise<CredentialGrant[]>;
}

export async function handleCredentialRequest(
  request: Request,
  dependencies: CredentialHttpDependencies,
): Promise<Response> {
  if (request.method !== "POST") return error(405, "method_not_allowed");
  const authorization = request.headers.get("authorization");
  const worker = await dependencies.authenticateWorker(authorization);
  if (!worker) return error(401, "gateway_worker_unauthorized");

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return error(400, "gateway_credential_request_invalid");
  }
  const parsed = bodySchema.safeParse(rawBody);
  if (!parsed.success) return error(400, "gateway_credential_request_invalid");
  try {
    const grants = await dependencies.requestCredentialGrant({ ...worker, ...parsed.data });
    return Response.json({ grants }, {
      headers: { "cache-control": "no-store" },
    });
  } catch (failure) {
    const code = failure && typeof failure === "object" && "code" in failure
      && typeof failure.code === "string"
      && /^credential_[a-z_]{1,64}$/u.test(failure.code)
      ? failure.code
      : "gateway_credential_request_failed";
    return error(code === "credential_not_granted" ? 403 : 409, code);
  }
}

function error(status: number, code: string): Response {
  return Response.json({ ok: false, error: code }, {
    status,
    headers: { "cache-control": "no-store" },
  });
}
