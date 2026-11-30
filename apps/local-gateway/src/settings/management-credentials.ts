import { z } from "zod";

import type { ProjectBindingStore } from "../model/project-bindings";
import { credentialScopeHmacFingerprint } from "../vault/crypto";
import {
  VaultError,
  type CredentialAuditEntry,
  type CredentialMetadata,
  type VaultStore,
} from "../vault/store";
import type { CredentialEncryptionKey } from "../vault/crypto";

const NO_STORE = { "cache-control": "no-store" } as const;
const nameSchema = z.string().trim().min(1).max(191).regex(/^[A-Z_][A-Z0-9_]{0,190}$/u);
const purposeSchema = z.enum(["database", "git", "license", "mcp", "other"]);
const projectQuerySchema = z.object({
  projectId: z.string().trim().min(1).max(191),
}).strict();
const auditQuerySchema = z.object({
  projectId: z.string().trim().min(1).max(191),
  limit: z.coerce.number().int().min(1).max(200).optional(),
}).strict();
const credentialValuesSchema = z.object({
  projectId: z.string().trim().min(1).max(191),
  name: nameSchema,
  purpose: purposeSchema,
  value: z.string().min(1).max(1_048_576),
  expectedVersion: z.number().int().positive().nullable(),
}).strict();
const revokeSchema = z.object({
  projectId: z.string().trim().min(1).max(191),
  version: z.number().int().positive(),
}).strict();
const deleteSchema = z.object({
  projectId: z.string().trim().min(1).max(191),
}).strict();

export interface ManagementCredentialSession {
  userId: string;
  companyId: string;
  haGroupId: string;
  nodeId: string;
}

export interface ManagementCredentialDependencies {
  session: ManagementCredentialSession | null;
  vault: VaultStore;
  projectBindings: ProjectBindingStore;
  masterKey: CredentialEncryptionKey;
  onChanged?: () => Promise<void>;
}

export async function handleManagementCredentialsRequest(
  request: Request,
  dependencies: ManagementCredentialDependencies,
): Promise<Response> {
  if (!dependencies.session) return failure(401, "management_authentication_required");
  const url = new URL(request.url);
  try {
    if (url.pathname === "/management/credentials") {
      if (request.method === "GET") {
        const project = projectQuerySchema.parse({ projectId: url.searchParams.get("projectId") });
        await assertProjectBound(project.projectId, dependencies);
        const [credentials, usage, audit] = await Promise.all([
          dependencies.vault.listMetadata({
            companyId: dependencies.session.companyId,
            projectId: project.projectId,
          }),
          dependencies.vault.listUsageSummary({
            companyId: dependencies.session.companyId,
            projectId: project.projectId,
          }),
          dependencies.vault.listAudit({
            companyId: dependencies.session.companyId,
            projectId: project.projectId,
            limit: 20,
          }),
        ]);
        const usageByName = new Map(usage.map((entry) => [entry.name, entry]));
        return Response.json({
          credentials: credentials.map((credential) => publicMetadata(
            credential,
            dependencies,
            project.projectId,
            usageByName.get(credential.name),
          )),
          audit: audit.map(publicAudit),
        }, { headers: NO_STORE });
      }
      if (request.method === "POST") {
        const body = credentialValuesSchema.parse(await request.json());
        if (body.expectedVersion !== null) return failure(400, "management_request_invalid");
        await assertProjectBound(body.projectId, dependencies);
        const credential = await dependencies.vault.put({
          companyId: dependencies.session.companyId,
          projectId: body.projectId,
          name: body.name,
          purpose: body.purpose,
          plaintext: body.value,
          expectedVersion: null,
          masterKey: dependencies.masterKey,
          actorUserId: dependencies.session.userId,
        });
        await dependencies.onChanged?.();
        return Response.json({
          credential: publicMetadata(credential, dependencies, body.projectId),
        }, { status: 201, headers: NO_STORE });
      }
      return failure(405, "method_not_allowed");
    }

    const auditMatch = /^\/management\/credentials\/([A-Z_][A-Z0-9_]{0,190})\/audit$/u.exec(url.pathname);
    if (auditMatch && request.method === "GET") {
      const query = auditQuerySchema.parse({
        projectId: url.searchParams.get("projectId"),
        limit: url.searchParams.get("limit") ?? undefined,
      });
      await assertProjectBound(query.projectId, dependencies);
      const entries = await dependencies.vault.listAudit({
        companyId: dependencies.session.companyId,
        projectId: query.projectId,
        name: decodeURIComponent(auditMatch[1]!),
        limit: query.limit,
      });
      return Response.json({ audit: entries.map(publicAudit) }, { headers: NO_STORE });
    }

    const revokeMatch = /^\/management\/credentials\/([A-Z_][A-Z0-9_]{0,190})\/revoke$/u.exec(url.pathname);
    if (revokeMatch && request.method === "POST") {
      const body = revokeSchema.parse(await request.json());
      await assertProjectBound(body.projectId, dependencies);
      await dependencies.vault.revoke({
        companyId: dependencies.session.companyId,
        projectId: body.projectId,
        name: decodeURIComponent(revokeMatch[1]!),
        version: body.version,
        actorUserId: dependencies.session.userId,
      });
      await dependencies.onChanged?.();
      return Response.json({ ok: true }, { headers: NO_STORE });
    }

    const baseMatch = /^\/management\/credentials\/([A-Z_][A-Z0-9_]{0,190})$/u.exec(url.pathname);
    if (baseMatch && request.method === "GET") {
      const project = projectQuerySchema.parse({ projectId: url.searchParams.get("projectId") });
      await assertProjectBound(project.projectId, dependencies);
      const credential = await dependencies.vault.readMetadata({
        companyId: dependencies.session.companyId,
        projectId: project.projectId,
        name: decodeURIComponent(baseMatch[1]!),
      });
      if (!credential) return failure(404, "credential_not_found");
      const usage = (await dependencies.vault.listUsageSummary({
        companyId: dependencies.session.companyId,
        projectId: project.projectId,
      })).find((entry) => entry.name === credential.name);
      return Response.json({
        credential: publicMetadata(credential, dependencies, project.projectId, usage),
      }, { headers: NO_STORE });
    }
    if (baseMatch && request.method === "DELETE") {
      const body = deleteSchema.parse(await request.json());
      await assertProjectBound(body.projectId, dependencies);
      await dependencies.vault.delete({
        companyId: dependencies.session.companyId,
        projectId: body.projectId,
        name: decodeURIComponent(baseMatch[1]!),
        actorUserId: dependencies.session.userId,
      });
      await dependencies.onChanged?.();
      return Response.json({ ok: true }, { headers: NO_STORE });
    }
    if (baseMatch && request.method === "PUT") {
      const body = credentialValuesSchema.parse(await request.json());
      const name = decodeURIComponent(baseMatch[1]!);
      if (body.name !== name || body.expectedVersion === null) {
        return failure(400, "management_request_invalid");
      }
      await assertProjectBound(body.projectId, dependencies);
      const credential = await dependencies.vault.put({
        companyId: dependencies.session.companyId,
        projectId: body.projectId,
        name,
        purpose: body.purpose,
        plaintext: body.value,
        expectedVersion: body.expectedVersion,
        masterKey: dependencies.masterKey,
        actorUserId: dependencies.session.userId,
      });
      await dependencies.onChanged?.();
      return Response.json({
        credential: publicMetadata(credential, dependencies, body.projectId),
      }, { headers: NO_STORE });
    }
    return failure(404, "not_found");
  } catch (error) {
    if (error instanceof z.ZodError) return failure(400, "management_request_invalid");
    const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code
      : error instanceof VaultError ? error.code : "management_request_invalid";
    const status = code === "credential_version_conflict" ? 409
      : code === "credential_project_not_bound" || code === "credential_project_binding_mismatch" ? 403
        : code === "credential_not_found" ? 404
          : 400;
    return failure(status, code);
  }
}

async function assertProjectBound(projectId: string, dependencies: ManagementCredentialDependencies): Promise<void> {
  const haGroupId = await dependencies.projectBindings.resolveHaGroup(projectId);
  if (!haGroupId) {
    const error = new Error("credential_project_not_bound");
    Object.assign(error, { code: "credential_project_not_bound" });
    throw error;
  }
  if (haGroupId !== dependencies.session!.haGroupId) {
    const error = new Error("credential_project_binding_mismatch");
    Object.assign(error, { code: "credential_project_binding_mismatch" });
    throw error;
  }
}

function publicMetadata(
  metadata: CredentialMetadata,
  dependencies: ManagementCredentialDependencies,
  projectId: string,
  usage?: { lastUsedAt: string | null; activeTaskCount: number },
) {
  return {
    name: metadata.name,
    purpose: metadata.purpose,
    version: metadata.version,
    status: metadata.status,
    updatedAt: metadata.updatedAt,
    scopeFingerprint: credentialScopeHmacFingerprint({
      companyId: dependencies.session!.companyId,
      projectId,
      name: metadata.name,
    }, dependencies.masterKey),
    lastUsedAt: usage?.lastUsedAt ?? null,
    activeTaskCount: usage?.activeTaskCount ?? 0,
  };
}

function publicAudit(entry: CredentialAuditEntry) {
  return {
    name: entry.name,
    action: entry.action,
    purpose: entry.purpose,
    version: entry.version,
    result: entry.result,
    occurredAt: entry.occurredAt,
    actorDigest: entry.actorDigest,
    taskDigest: entry.taskDigest,
  };
}

function failure(status: number, errorCode: string): Response {
  return Response.json({ ok: false, errorCode }, { status, headers: NO_STORE });
}
