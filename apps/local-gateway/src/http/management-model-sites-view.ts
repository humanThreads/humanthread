import type { ProjectBindingStore } from "../model/project-bindings";
import type { ModelSiteStore } from "../model/site-store";
import type { ManagementModelSitesView } from "./management-console";

export async function loadManagementModelSitesView(input: {
  projectBindings: ProjectBindingStore;
  modelSites: ModelSiteStore;
  selectedProjectId: string | null;
  mayMutate: boolean;
}): Promise<ManagementModelSitesView> {
  const projects = await input.projectBindings.list();
  if (!input.mayMutate || projects.length === 0) {
    return { projects: [], selectedProjectId: null, sites: [] };
  }

  const selectedProjectId = input.selectedProjectId
    && projects.some((project) => project.projectId === input.selectedProjectId)
    ? input.selectedProjectId
    : projects[0]!.projectId;
  const sites = await input.modelSites.list({ projectId: selectedProjectId });
  return {
    projects: projects.map((project) => ({
      projectId: project.projectId,
      name: project.name,
      binding: "active" as const,
      siteCount: project.projectId === selectedProjectId ? sites.length : 0,
    })),
    selectedProjectId,
    sites: sites.map((site) => ({
      siteId: site.siteId,
      name: site.name,
      provider: site.provider,
      protocol: site.protocol,
      endpointHost: site.endpointHost,
      credentialVersion: site.credentialVersion,
      models: site.models.map((model) => ({ ...model })),
      routeCount: site.routes.length,
      status: site.status === "enabled" ? "enabled" as const : "disabled" as const,
      health: site.health,
      revision: site.revision,
      timeoutMs: site.timeoutMs,
      maxRetries: site.maxRetries,
      maxConcurrency: site.maxConcurrency,
      priority: site.priority,
      latestProbe: site.latestProbe
        ? {
            outcome: site.latestProbe.outcome,
            latencyMs: site.latestProbe.latencyMs,
            checkedAt: site.latestProbe.checkedAt,
          }
        : null,
      audit: site.audit.map((entry) => ({
        action: entry.action,
        configVersion: entry.configVersion,
        occurredAt: entry.occurredAt,
      })),
    })),
  };
}
