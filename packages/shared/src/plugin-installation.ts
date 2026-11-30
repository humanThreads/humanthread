import {
  createPublicKey,
  verify,
  type JsonWebKey,
} from "node:crypto";

import { z } from "zod";

export const pluginDigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
export const pluginPersistenceIdSchema = z.string().regex(/^[a-f0-9]{32}$/u);

export const pluginInstallationStatusSchema = z.enum(["enabled", "disabled", "uninstalled"]);
export const pluginInstallationVersionStatusSchema = z.enum(["active", "superseded", "revoked"]);
export const pluginInstallationAuditActionSchema = z.enum([
  "installed",
  "upgraded",
  "rolled_back",
  "disabled",
  "enabled",
  "uninstalled",
  "project_granted",
  "project_revoked",
]);

const isoDateTimeSchema = z.iso.datetime();

export const pluginInstallationSummarySchema = z.object({
  id: pluginPersistenceIdSchema,
  companyId: z.string().trim().min(1).max(64),
  packageId: z.string().trim().min(3).max(191),
  displayName: z.string().trim().min(1).max(191),
  version: z.string().trim().min(1).max(128),
  digest: pluginDigestSchema,
  status: pluginInstallationStatusSchema,
  revision: z.number().int().positive(),
  grantedProjectCount: z.number().int().nonnegative(),
  createdAt: isoDateTimeSchema,
  updatedAt: isoDateTimeSchema,
}).strict();

export const pluginInstallationVersionSchema = z.object({
  id: pluginPersistenceIdSchema,
  packageVersionId: pluginPersistenceIdSchema,
  version: z.string().trim().min(1).max(128),
  digest: pluginDigestSchema,
  permissions: z.array(z.string().trim().min(1).max(128)).max(64),
  signatureStatus: z.literal("trusted"),
  status: pluginInstallationVersionStatusSchema,
  activatedAt: isoDateTimeSchema,
  supersededAt: isoDateTimeSchema.nullable(),
}).strict();

export const pluginInstallationAuditSchema = z.object({
  id: pluginPersistenceIdSchema,
  installationId: pluginPersistenceIdSchema,
  actorUserId: z.string().trim().min(1).max(64),
  action: pluginInstallationAuditActionSchema,
  revision: z.number().int().positive(),
  metadata: z.record(z.string(), z.unknown()),
  createdAt: isoDateTimeSchema,
}).strict();

export const pluginProjectGrantSchema = z.object({
  id: pluginPersistenceIdSchema,
  installationId: pluginPersistenceIdSchema,
  installationVersionId: pluginPersistenceIdSchema,
  projectId: z.string().trim().min(1).max(64),
  permissions: z.array(z.string().trim().min(1).max(128)).max(64),
  status: z.enum(["active", "revoked"]),
  createdAt: isoDateTimeSchema,
  revokedAt: isoDateTimeSchema.nullable(),
}).strict();

export type PluginInstallationStatus = z.infer<typeof pluginInstallationStatusSchema>;
export type PluginInstallationVersionStatus = z.infer<typeof pluginInstallationVersionStatusSchema>;
export type PluginInstallationAuditAction = z.infer<typeof pluginInstallationAuditActionSchema>;
export type PluginInstallationSummary = z.infer<typeof pluginInstallationSummarySchema>;
export type PluginInstallationVersion = z.infer<typeof pluginInstallationVersionSchema>;
export type PluginInstallationAudit = z.infer<typeof pluginInstallationAuditSchema>;
export type PluginProjectGrant = z.infer<typeof pluginProjectGrantSchema>;

export interface PluginTrustRootWindow {
  publisherId: string;
  notBefore: Date;
  expiresAt: Date;
  revokedAt: Date | null;
}

export function pluginSignatureMessage(packageDigest: string): string {
  return `humanthread-plugin-v1\0${pluginDigestSchema.parse(packageDigest)}`;
}

export function verifyPluginPackageSignature(input: {
  publicKeyJwk: JsonWebKey;
  publisherId: string;
  digest: string;
  signature: string;
  trustRoot: PluginTrustRootWindow;
  now: Date;
}): void {
  const now = validDate(input.now);
  if (input.trustRoot.publisherId !== input.publisherId) {
    throw pluginError("plugin_trust_root_publisher_mismatch", "Plugin trust root publisher does not match the package");
  }
  if (input.trustRoot.revokedAt !== null && input.trustRoot.revokedAt <= now) {
    throw pluginError("plugin_trust_root_revoked", "Plugin trust root is revoked");
  }
  if (now < input.trustRoot.notBefore) {
    throw pluginError("plugin_trust_root_not_yet_valid", "Plugin trust root is not yet valid");
  }
  if (now >= input.trustRoot.expiresAt) {
    throw pluginError("plugin_trust_root_expired", "Plugin trust root is expired");
  }

  const digest = pluginDigestSchema.parse(input.digest);
  const signature = Buffer.from(input.signature, "base64");
  if (signature.length === 0) {
    throw pluginError("plugin_signature_invalid", "Plugin package signature is invalid");
  }
  let valid = false;
  try {
    valid = verify(
      null,
      Buffer.from(pluginSignatureMessage(digest), "utf8"),
      createPublicKey({ key: input.publicKeyJwk as never, format: "jwk" }),
      signature,
    );
  } catch {
    valid = false;
  }
  if (!valid) throw pluginError("plugin_signature_invalid", "Plugin package signature is invalid");
}

function validDate(value: Date): Date {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw pluginError("plugin_validation_failed", "Plugin installation timestamp is invalid");
  }
  return value;
}

function pluginError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}
