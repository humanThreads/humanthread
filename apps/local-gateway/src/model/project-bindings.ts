import { z } from "zod";

import type { GatewayDatabase } from "../persistence/sqlite";
import { deriveGatewayPersistenceId } from "../persistence/gateway-id";

const idSchema = z.string().regex(/^[a-f0-9]{32}$/u);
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
const replaceSchema = z.object({
  companyId: referenceSchema,
  haGroupId: idSchema,
  projects: z.array(z.object({
    projectId: referenceSchema,
    name: referenceSchema,
    credentialRequirements: z.array(credentialRequirementSchema).max(200).default([]),
  }).strict()).max(10_000),
}).strict();

export type ProjectCredentialRequirement = z.infer<typeof credentialRequirementSchema>;

export interface ProjectBinding {
  projectId: string;
  name: string;
  configVersion: number;
  credentialRequirements: ProjectCredentialRequirement[];
}

export interface ProjectBindingStore {
  list(): Promise<ProjectBinding[]>;
  resolveHaGroup(projectId: string): Promise<string | null>;
  replace(input: z.input<typeof replaceSchema>): Promise<void>;
}

export function createUnconfiguredProjectBindingStore(): ProjectBindingStore {
  return {
    async list() {
      return [];
    },
    async resolveHaGroup(_projectId) {
      return null;
    },
    async replace(_input) {
      throw new ProjectBindingStoreError(
        "gateway_project_scope_unconfigured",
        "Gateway company and HA group scope is not configured",
      );
    },
  };
}

export class ProjectBindingStoreError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "ProjectBindingStoreError";
  }
}

export function createSqliteProjectBindingStore(input: {
  database: GatewayDatabase;
  scope: { companyId: string; haGroupId: string; nodeId: string };
  now?: () => Date;
}): ProjectBindingStore {
  const now = input.now ?? (() => new Date());
  const companyDigest = () => digest("company", input.scope.companyId);
  const haGroupDigest = () => digest("ha-group", input.scope.haGroupId);

  return {
    async list() {
      return input.database.queryAll(`
        SELECT project_ref, project_name, config_version, credential_requirements_json
        FROM gateway_project_bindings
        WHERE company_digest = ? AND ha_group_digest = ? AND status = 'active'
        ORDER BY project_name ASC, project_ref ASC
      `, companyDigest(), haGroupDigest()).map((row) => ({
        projectId: String(row.project_ref),
        name: String(row.project_name),
        configVersion: Number(row.config_version),
        credentialRequirements: z.array(credentialRequirementSchema).parse(
          JSON.parse(String(row.credential_requirements_json)),
        ),
      }));
    },
    async resolveHaGroup(projectId) {
      const parsed = referenceSchema.parse(projectId);
      const row = input.database.queryOne(`
        SELECT ha_group_digest FROM gateway_project_bindings
        WHERE company_digest = ? AND ha_group_digest = ? AND project_digest = ? AND status = 'active'
      `, companyDigest(), haGroupDigest(), digest("project", parsed));
      return row ? input.scope.haGroupId : null;
    },
    async replace(raw) {
      const parsed = replaceSchema.parse(raw);
      if (parsed.companyId !== input.scope.companyId || parsed.haGroupId !== input.scope.haGroupId) {
        throw new ProjectBindingStoreError(
          "gateway_project_scope_mismatch",
          "Project binding sync is outside this gateway scope",
        );
      }
      const observedAt = now().toISOString();
      const projects = [...new Map(parsed.projects.map((project) => [project.projectId, project])).values()];
      const existing = input.database.queryAll(`
        SELECT project_digest, config_version FROM gateway_project_bindings
        WHERE company_digest = ? AND ha_group_digest = ?
      `, companyDigest(), haGroupDigest());
      const existingVersions = new Map(existing.map((row) => [
        String(row.project_digest),
        Number(row.config_version),
      ]));
      input.database.transaction(() => {
        input.database.execute(`
          UPDATE gateway_project_bindings SET
            status = 'inactive', config_version = config_version + 1, updated_at = ?
          WHERE company_digest = ? AND ha_group_digest = ? AND status = 'active'
        `, observedAt, companyDigest(), haGroupDigest());
        for (const project of projects) {
          const projectDigest = digest("project", project.projectId);
          const bindingId = digest("project-binding", `${companyDigest()}\0${haGroupDigest()}\0${projectDigest}`);
          const configVersion = (existingVersions.get(projectDigest) ?? 0) + 1;
          input.database.execute(`
            INSERT INTO gateway_project_bindings (
              binding_id, company_digest, ha_group_digest, project_digest, project_ref,
              project_name, credential_requirements_json, status, config_version, observed_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
            ON CONFLICT(company_digest, ha_group_digest, project_digest) DO UPDATE SET
              project_ref = excluded.project_ref,
              project_name = excluded.project_name,
              credential_requirements_json = excluded.credential_requirements_json,
              status = 'active',
              config_version = excluded.config_version,
              observed_at = excluded.observed_at,
              updated_at = excluded.updated_at
          `, bindingId, companyDigest(), haGroupDigest(), projectDigest, project.projectId,
          project.name, JSON.stringify(project.credentialRequirements), configVersion, observedAt, observedAt);
        }
      });
    },
  };
}

function digest(kind: string, value: string): string {
  return deriveGatewayPersistenceId(kind, value);
}
