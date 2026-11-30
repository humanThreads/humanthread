import { credentialScopeHmacFingerprint, type CredentialEncryptionKey } from "../vault/crypto";
import type { ProjectBindingStore } from "../model/project-bindings";
import type { VaultStore } from "../vault/store";
import type {
  ManagementCredentialAuditView,
  ManagementCredentialsView,
} from "./management-console";

export async function loadManagementCredentialsView(input: {
  companyId: string;
  projectBindings: ProjectBindingStore;
  vault: VaultStore;
  selectedProjectId: string | null;
  mayMutate: boolean;
  masterKey: CredentialEncryptionKey;
}): Promise<ManagementCredentialsView> {
  const projects = await input.projectBindings.list();
  if (!input.mayMutate || projects.length === 0) {
    return { projects: [], selectedProjectId: null, credentials: [], audit: [] };
  }
  const selectedProjectId = input.selectedProjectId
    && projects.some((project) => project.projectId === input.selectedProjectId)
    ? input.selectedProjectId
    : projects[0]!.projectId;
  const [credentials, usage, audit] = await Promise.all([
    input.vault.listMetadata({
      companyId: input.companyId,
      projectId: selectedProjectId,
    }),
    input.vault.listUsageSummary({
      companyId: input.companyId,
      projectId: selectedProjectId,
    }),
    input.vault.listAudit({
      companyId: input.companyId,
      projectId: selectedProjectId,
      limit: 20,
    }),
  ]);
  const usageByName = new Map(usage.map((entry) => [entry.name, entry]));
  const scopeRefFor = (name: string) => credentialScopeHmacFingerprint({
    companyId: input.companyId,
    projectId: selectedProjectId,
    name,
  }, input.masterKey);
  const selectedRequirements = projects.find((project) => project.projectId === selectedProjectId)
    ?.credentialRequirements ?? [];
  const credentialsByName = new Map(credentials.map((credential) => [credential.name, credential]));
  const mergedCredentials = selectedRequirements.map((requirement) => {
    const credential = credentialsByName.get(requirement.name);
    const usageEntry = usageByName.get(requirement.name);
    return {
      name: requirement.name,
      purpose: requirement.purpose,
      version: credential?.version ?? null,
      // The platform projection describes the desired requirement. Presence in
      // the local vault is the only evidence that this gateway can serve it.
      status: localCredentialStatus(credential?.status),
      executionTargets: requirement.executionTargets,
      revision: requirement.revision,
      sourceType: requirement.sourceType,
      reference: requirement.reference,
      updatedAt: credential?.updatedAt ?? null,
      scopeRef: scopeRefFor(requirement.name),
      lastUsedAt: usageEntry?.lastUsedAt ?? null,
      activeTaskCount: usageEntry?.activeTaskCount ?? 0,
    };
  });
  const requirementNames = new Set(selectedRequirements.map((requirement) => requirement.name));
  for (const credential of credentials) {
    if (requirementNames.has(credential.name)) continue;
    const usageEntry = usageByName.get(credential.name);
    mergedCredentials.push({
      name: credential.name,
      purpose: credential.purpose,
      version: credential.version,
      status: credential.status,
      executionTargets: ["worker"],
      revision: 1,
      sourceType: "humanthread",
      reference: credential.name,
      updatedAt: credential.updatedAt,
      scopeRef: scopeRefFor(credential.name),
      lastUsedAt: usageEntry?.lastUsedAt ?? null,
      activeTaskCount: usageEntry?.activeTaskCount ?? 0,
    });
  }
  return {
    projects: projects.map((project) => {
      const requirements = project.credentialRequirements;
      if (project.projectId !== selectedProjectId) {
        return {
          projectId: project.projectId,
          name: project.name,
          credentialCount: requirements.length,
          missingCredentialCount: requirements.filter((requirement) => requirement.status === "missing").length,
        };
      }
      return {
        projectId: project.projectId,
        name: project.name,
        credentialCount: mergedCredentials.length,
        missingCredentialCount: mergedCredentials.filter((credential) => credential.status === "missing").length,
      };
    }),
    selectedProjectId,
    credentials: mergedCredentials,
    audit: audit.map((entry): ManagementCredentialAuditView => ({
      name: entry.name,
      action: entry.action,
      purpose: entry.purpose,
      version: entry.version,
      result: entry.result,
      occurredAt: entry.occurredAt,
      actorDigest: entry.actorDigest,
      taskDigest: entry.taskDigest,
    })),
  };
}

function localCredentialStatus(
  status: ManagementCredentialsView["credentials"][number]["status"] | undefined,
): ManagementCredentialsView["credentials"][number]["status"] {
  return status ?? "missing";
}
