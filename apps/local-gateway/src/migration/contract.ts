import { z } from "zod";

const gatewayCredentialPurposeSchema = z.enum(["database", "git", "license", "mcp", "other"]);

/**
 * U12.2 migration exchange contract.
 *
 * Platform legacy model sites and project environment credentials are handed to
 * the company local gateway exactly once. The gateway persists them into its
 * SQLite model-site tables and AES-256-GCM Vault, then returns a secret-free
 * receipt. Only the receipt (versions, scope HMAC fingerprints and gateway
 * references) travels back to the platform; values never appear in receipts,
 * audit rows or logs.
 */

const digest32Schema = z.string().regex(/^[a-f0-9]{32}$/u);
const digest64Schema = z.string().regex(/^[a-f0-9]{64}$/u);
const scopeRefSchema = z.string().regex(/^[a-f0-9]{32}$/u);

export const gatewayMigrationModelSchema = z.object({
  model: z.string().trim().min(1).max(191),
  displayName: z.string().trim().min(1).max(191),
}).strict();

export const gatewayMigrationModelSiteEntrySchema = z.object({
  kind: z.literal("model_site"),
  /** Platform-side opaque identifier; only its MD5 digest is persisted. */
  sourceRef: digest32Schema,
  name: z.string().trim().min(1).max(191),
  provider: z.string().trim().min(1).max(64),
  protocol: z.enum(["openai_responses", "anthropic_messages"]),
  endpoint: z.url().max(2_048),
  models: z.array(gatewayMigrationModelSchema).min(1).max(1_000),
  credentialName: z.string().trim().min(1).max(191).regex(/^[A-Z_][A-Z0-9_]{0,190}$/u),
  apiKey: z.string().min(1).max(1_048_576),
  priority: z.number().int().nonnegative().max(1_000),
  timeoutMs: z.number().int().min(100).max(600_000),
  maxRetries: z.number().int().min(0).max(10),
  maxConcurrency: z.number().int().min(1).max(10_000),
}).strict();

export const gatewayMigrationCredentialEntrySchema = z.object({
  kind: z.literal("environment_credential"),
  sourceRef: digest32Schema,
  name: z.string().trim().min(1).max(191),
  purpose: gatewayCredentialPurposeSchema,
  value: z.string().min(1).max(32_768),
}).strict();

export const gatewayMigrationEntrySchema = z.discriminatedUnion("kind", [
  gatewayMigrationModelSiteEntrySchema,
  gatewayMigrationCredentialEntrySchema,
]);

export const gatewayMigrationPackageSchema = z.object({
  schemaVersion: z.literal(1),
  batchId: digest32Schema,
  companyId: z.string().trim().min(1).max(191),
  haGroupId: digest32Schema,
  projectId: z.string().trim().min(1).max(191),
  /** Active binding version snapshot taken when the batch was requested. */
  bindingVersion: z.number().int().positive(),
  entries: z.array(gatewayMigrationEntrySchema).min(1).max(500),
  issuedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
}).strict();

export const gatewayMigrationReceiptEntrySchema = z.object({
  sourceRef: digest32Schema,
  kind: z.enum(["model_site", "environment_credential"]),
  name: z.string().trim().min(1).max(191),
  purpose: gatewayCredentialPurposeSchema.nullable(),
  version: z.number().int().positive(),
  scopeRef: scopeRefSchema,
  gatewayRef: digest32Schema,
  routeVersion: z.number().int().positive().nullable(),
  result: z.enum(["applied", "already_applied"]),
}).strict();

export const gatewayMigrationBackupSchema = z.object({
  digest: digest64Schema,
  verified: z.boolean(),
}).strict();

export const gatewayMigrationReceiptSchema = z.object({
  schemaVersion: z.literal(1),
  batchId: digest32Schema,
  gatewayId: digest32Schema,
  companyDigest: digest32Schema,
  haGroupId: digest32Schema,
  projectDigest: digest32Schema,
  bindingVersion: z.number().int().positive(),
  entries: z.array(gatewayMigrationReceiptEntrySchema).min(1).max(500),
  /** True only when a fresh database handle re-read every migrated value. */
  restartVerified: z.boolean(),
  backup: gatewayMigrationBackupSchema,
  completedAt: z.iso.datetime(),
}).strict();

export type GatewayMigrationPackage = z.infer<typeof gatewayMigrationPackageSchema>;
export type GatewayMigrationEntry = z.infer<typeof gatewayMigrationEntrySchema>;
export type GatewayMigrationReceipt = z.infer<typeof gatewayMigrationReceiptSchema>;
export type GatewayMigrationReceiptEntry = z.infer<typeof gatewayMigrationReceiptEntrySchema>;

/** Stable error codes shared by the gateway receiver and platform APIs. */
export const gatewayMigrationErrorCodes = [
  "migration_batch_not_found",
  "migration_batch_in_progress",
  "migration_binding_mismatch",
  "migration_binding_version_conflict",
  "migration_expired",
  "migration_gateway_offline",
  "migration_vault_unavailable",
  "migration_capacity_exceeded",
  "migration_package_invalid",
  "migration_receipt_mismatch",
  "migration_receipt_required",
  "migration_backup_failed",
  "migration_cleanup_blocked",
  "legacy_worker_path_migration_required",
] as const;

export type GatewayMigrationErrorCode = (typeof gatewayMigrationErrorCodes)[number];
