import type { ProjectMcpRuntimeServer } from "../../../../../packages/shared/src/index";
import { normalizeAgentProvider, type AgentProvider } from "../../../../../packages/shared/src/index";
import { assembleProjectMcpRuntimeServers } from "../orchestration/worker-commands";

type WorkerResourceScope = {
  ownerType: "personal" | "company";
  ownerUserId: string | null;
  companyId: string | null;
};

type WorkerStageConfiguration = {
  provider: AgentProvider;
  siteId: string;
  model: string;
  reasoningEffort: string;
};

export type DirectWorkerRuntime = {
  provider: AgentProvider;
  endpoint: string;
  apiKey: string;
  model: string;
  reasoningEffort: string;
  projectMcpServers?: ProjectMcpRuntimeServer[];
  projectMcpEnvironment?: Record<string, string>;
};

export interface DirectWorkerRuntimeDependencies {
  loadProject(projectId: string): Promise<WorkerResourceScope | null>;
  loadBinding(projectId: string): Promise<{ workerStageConfigurations: unknown } | null>;
  loadProjectMcp?(projectId: string): Promise<unknown>;
  resolveProjectEnvironmentSecrets?(input: { projectId: string; names: string[] }): Promise<Record<string, string>>;
  resolveModelSiteSecret(input: {
    scope: WorkerResourceScope;
    siteId: string;
  }): Promise<{ id: string; endpoint: string; apiKeyReference: string; apiKey: string; provider?: AgentProvider | null }>;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function firstStageConfiguration(value: unknown): WorkerStageConfiguration | null {
  const stages = record(value);
  if (!stages) return null;
  // A JSON object's key order is not stable across storage round-trips, so the
  // default is chosen by an explicit sort instead of Object.values order.
  for (const key of Object.keys(stages).sort()) {
    const stage = record(stages[key]);
    if (
      typeof stage?.siteId === "string"
      && typeof stage.model === "string"
      && typeof stage.reasoningEffort === "string"
    ) {
      return {
        provider: normalizeAgentProvider(stage.provider),
        siteId: stage.siteId,
        model: stage.model,
        reasoningEffort: stage.reasoningEffort,
      };
    }
  }
  return null;
}

export async function resolveDirectWorkerRuntime(
  projectId: string,
  dependencies: DirectWorkerRuntimeDependencies,
  /** Session-level choice made at creation time; takes priority over the project default. */
  selection?: { provider?: AgentProvider; siteId: string; model: string; reasoningEffort: string } | null,
): Promise<DirectWorkerRuntime> {
  const [project, binding] = await Promise.all([
    dependencies.loadProject(projectId),
    dependencies.loadBinding(projectId),
  ]);
  if (!project) {
    throw Object.assign(new Error("项目尚未配置 Worker 模型，无法启动无任务会话"), {
      code: "worker_direct_runtime_missing",
    });
  }
  const chosen = selection ?? firstStageConfiguration(binding?.workerStageConfigurations);
  if (!chosen) {
    throw Object.assign(new Error("项目尚未配置 Worker 模型，无法启动无任务会话"), {
      code: "worker_direct_runtime_missing",
    });
  }
  const secret = await dependencies.resolveModelSiteSecret({
    scope: project,
    siteId: chosen.siteId,
  });
  const provider = normalizeAgentProvider(selection?.provider ?? chosen.provider);
  const siteProvider = normalizeAgentProvider(secret.provider);
  if (secret.provider !== undefined && secret.provider !== null && siteProvider !== provider) {
    throw Object.assign(new Error("所选会话 provider 与模型站点 provider 不一致"), {
      code: "worker_direct_provider_mismatch",
    });
  }
  const mcp = dependencies.loadProjectMcp && dependencies.resolveProjectEnvironmentSecrets
    ? await assembleProjectMcpRuntimeServers({
        mcpConfiguration: await dependencies.loadProjectMcp(projectId),
        resolveProjectEnvironmentSecrets: (names) => dependencies.resolveProjectEnvironmentSecrets!({ projectId, names }),
      })
    : { servers: [], environment: {} };
  return {
    provider,
    endpoint: secret.endpoint,
    apiKey: secret.apiKey,
    model: chosen.model,
    reasoningEffort: chosen.reasoningEffort,
    ...(mcp.servers.length > 0 ? {
      projectMcpServers: mcp.servers,
      projectMcpEnvironment: mcp.environment,
    } : {}),
  };
}
