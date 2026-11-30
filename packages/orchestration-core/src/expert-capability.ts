import { createHash } from "node:crypto";

export interface CapabilityIO {
  key: string;
  name: string;
  required: boolean;
}

export interface CapabilityValidationSample {
  name: string;
  input: unknown;
  expectedOutputKeys: string[];
}

export interface CapabilityModelPolicy {
  provider: string;
  model?: string;
  siteId?: string;
}

export interface CapabilityDefinition {
  key: string;
  name: string;
  professionalSummary: string;
  inputs: CapabilityIO[];
  outputs: CapabilityIO[];
  toolKeys: string[];
  pluginKeys: string[];
  modelPolicy: CapabilityModelPolicy;
  validationSamples: CapabilityValidationSample[];
  source?: { kind: "manual" | "loop"; ref: string; version?: string };
}

export type CapabilityIssueCode =
  | "invalid_key"
  | "invalid_name"
  | "missing_professional_summary"
  | "duplicate_input"
  | "duplicate_output"
  | "missing_output"
  | "too_many_inputs"
  | "too_many_outputs"
  | "too_many_tools"
  | "too_many_plugins"
  | "duplicate_tool"
  | "duplicate_plugin"
  | "invalid_model_policy"
  | "missing_source"
  | "missing_validation_sample"
  | "invalid_validation_sample"
  | "unknown_validation_output";

export interface CapabilityIssue {
  code: CapabilityIssueCode;
  key?: string;
  field?: string;
}

export interface CapabilityVersionSnapshot {
  capabilityId: string;
  version: number;
  definition: CapabilityDefinition;
  checksum: string;
  publishedAt: string;
}

export interface CapabilityGrant {
  id?: string;
  projectId: string;
  capabilityId: string;
  version: number;
  status: "active" | "revoked";
  pluginKeys: string[];
}

export interface CapabilityProfile {
  id: string;
  status: "active" | "disabled";
  provider: string;
  model?: string;
  providerConfigReady: boolean;
}

export type CapabilityReadinessReason =
  | "ready"
  | "not_published"
  | "version_not_available"
  | "project_not_granted"
  | "grant_revoked"
  | "profile_missing"
  | "profile_disabled"
  | "model_site_missing"
  | "provider_mismatch"
  | "tool_not_authorized"
  | "plugin_not_granted"
  | "worker_missing";

export interface CapabilityReadinessInput {
  projectId: string;
  capability: { id: string; publishedVersion: number; definition: CapabilityDefinition };
  requestedVersion: number;
  grant: CapabilityGrant | null;
  profile: CapabilityProfile | null;
  readyToolKeys: ReadonlySet<string>;
  readyPluginKeys: ReadonlySet<string>;
  workerReady: boolean;
}

export interface CapabilityReadiness {
  ready: boolean;
  reason: CapabilityReadinessReason;
  evidence: Record<string, unknown>;
}

export type CapabilityAuthorization =
  | { ok: true; grant: CapabilityGrant }
  | { ok: false; reason: "project_not_granted" | "grant_revoked" | "version_not_granted" };

const isText = (value: unknown, max: number): value is string => typeof value === "string" && value.trim().length > 0 && value.trim().length <= max;
const isKey = (value: unknown): value is string => typeof value === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(value);
const isToken = (value: unknown): value is string => typeof value === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(value);

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function checksum(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

export function validateCapabilityDefinition(definition: CapabilityDefinition): CapabilityIssue[] {
  const issues: CapabilityIssue[] = [];
  if (!isKey(definition.key)) issues.push({ code: "invalid_key", key: definition.key });
  if (!isText(definition.name, 100)) issues.push({ code: "invalid_name" });
  if (!isText(definition.professionalSummary, 2_000)) issues.push({ code: "missing_professional_summary" });
  if (definition.inputs.length > 64) issues.push({ code: "too_many_inputs" });
  if (definition.outputs.length > 64) issues.push({ code: "too_many_outputs" });
  if (definition.toolKeys.length > 32) issues.push({ code: "too_many_tools" });
  if (definition.pluginKeys.length > 32) issues.push({ code: "too_many_plugins" });
  const inputKeys = new Set<string>();
  for (const input of definition.inputs) {
    if (!isKey(input.key) || !isText(input.name, 100) || typeof input.required !== "boolean" || inputKeys.has(input.key)) {
      issues.push({ code: "duplicate_input", key: input.key });
      continue;
    }
    inputKeys.add(input.key);
  }
  const outputKeys = new Set<string>();
  for (const output of definition.outputs) {
    if (!isKey(output.key) || !isText(output.name, 100) || typeof output.required !== "boolean" || outputKeys.has(output.key)) {
      issues.push({ code: "duplicate_output", key: output.key });
      continue;
    }
    outputKeys.add(output.key);
  }
  if (!definition.outputs.length) issues.push({ code: "missing_output" });
  const tools = new Set<string>();
  for (const tool of definition.toolKeys) {
    if (!isToken(tool) || tools.has(tool)) issues.push({ code: "duplicate_tool", key: tool });
    tools.add(tool);
  }
  const plugins = new Set<string>();
  for (const plugin of definition.pluginKeys) {
    if (!isToken(plugin) || plugins.has(plugin)) issues.push({ code: "duplicate_plugin", key: plugin });
    plugins.add(plugin);
  }
  const policy = definition.modelPolicy;
  if (!policy || !isText(policy.provider, 32) || (policy.model !== undefined && !isText(policy.model, 191))
    || (policy.siteId !== undefined && !isText(policy.siteId, 128))) {
    issues.push({ code: "invalid_model_policy" });
  }
  if (!definition.source || !["manual", "loop"].includes(definition.source.kind) || !isText(definition.source.ref, 191)
    || (definition.source.version !== undefined && !isText(definition.source.version, 64))) {
    issues.push({ code: "missing_source" });
  }
  if (!definition.validationSamples.length || definition.validationSamples.length > 8) {
    issues.push({ code: "missing_validation_sample" });
  }
  for (const sample of definition.validationSamples) {
    if (!isText(sample.name, 100) || sample.input === undefined || !Array.isArray(sample.expectedOutputKeys) || !sample.expectedOutputKeys.length) {
      issues.push({ code: "invalid_validation_sample" });
      continue;
    }
    for (const key of sample.expectedOutputKeys) {
      if (!outputKeys.has(key)) issues.push({ code: "unknown_validation_output", key });
    }
  }
  return issues;
}

export function publishCapabilityVersion(input: {
  capabilityId: string;
  version: number;
  definition: CapabilityDefinition;
  publishedAt: string;
}): CapabilityVersionSnapshot {
  if (!isText(input.capabilityId, 96)) throw new Error("capabilityId is invalid");
  if (!Number.isInteger(input.version) || input.version < 1) throw new Error("capability version is invalid");
  if (Number.isNaN(Date.parse(input.publishedAt))) throw new Error("publishedAt is invalid");
  const issues = validateCapabilityDefinition(input.definition);
  if (issues.length) throw new Error(`capability definition is invalid: ${issues.map((issue) => issue.code).join(",")}`);
  const frozen = structuredClone(input.definition);
  return {
    capabilityId: input.capabilityId,
    version: input.version,
    definition: frozen,
    checksum: checksum({ capabilityId: input.capabilityId, version: input.version, definition: frozen }),
    publishedAt: input.publishedAt,
  };
}

function readiness(reason: CapabilityReadinessReason, evidence: Record<string, unknown>): CapabilityReadiness {
  return { ready: reason === "ready", reason, evidence };
}

export function checkCapabilityReadiness(input: CapabilityReadinessInput): CapabilityReadiness {
  const base = {
    projectId: input.projectId,
    capabilityId: input.capability.id,
    version: input.requestedVersion,
    publishedVersion: input.capability.publishedVersion,
  };
  if (input.capability.publishedVersion < 1) return readiness("not_published", base);
  if (input.requestedVersion !== input.capability.publishedVersion) return readiness("version_not_available", base);
  if (!input.grant || input.grant.projectId !== input.projectId) return readiness("project_not_granted", base);
  if (input.grant.capabilityId !== input.capability.id || input.grant.version !== input.requestedVersion) {
    return readiness("version_not_available", { ...base, grantVersion: input.grant.version });
  }
  if (input.grant.status !== "active") return readiness("grant_revoked", base);
  if (!input.profile) return readiness("profile_missing", base);
  if (input.profile.status !== "active") return readiness("profile_disabled", { ...base, profileId: input.profile.id });
  if (!input.profile.providerConfigReady) return readiness("model_site_missing", { ...base, profileId: input.profile.id });
  if (input.profile.provider !== input.capability.definition.modelPolicy.provider) {
    return readiness("provider_mismatch", { ...base, profileId: input.profile.id });
  }
  const definitions = input.capability.definition;
  if (definitions.toolKeys.some((tool) => !input.readyToolKeys.has(tool))) {
    return readiness("tool_not_authorized", base);
  }
  if (definitions.pluginKeys.some((plugin) => !input.grant!.pluginKeys.includes(plugin) || !input.readyPluginKeys.has(plugin))) {
    return readiness("plugin_not_granted", base);
  }
  if (!input.workerReady) return readiness("worker_missing", base);
  return readiness("ready", { ...base, profileId: input.profile.id, capabilityVersionId: `${input.capability.id}:${input.requestedVersion}` });
}

export function authorizeCapabilityVersion(
  grant: CapabilityGrant | null,
  requested: { projectId: string; capabilityId: string; version: number },
): CapabilityAuthorization {
  if (!grant || grant.projectId !== requested.projectId) return { ok: false, reason: "project_not_granted" };
  if (grant.status !== "active") return { ok: false, reason: "grant_revoked" };
  if (grant.capabilityId !== requested.capabilityId || grant.version !== requested.version) {
    return { ok: false, reason: "version_not_granted" };
  }
  return { ok: true, grant };
}
