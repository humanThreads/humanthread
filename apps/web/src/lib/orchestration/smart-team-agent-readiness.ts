export type AgentReadinessFix = { fixHref: string; fixLabel: string };

export interface AgentReadinessInput {
  /** Execution profiles that exist in this space. */
  profileCount: number;
  /** Profiles this project has allowed through its execution bindings. */
  allowedProfileCount: number;
  /** A smart-team runner is registered and ready. */
  runnerAvailable: boolean;
  /** A model site is configured for the profile. */
  modelSiteAvailable: boolean;
}

export interface AgentReadinessView {
  ready: boolean;
  reason: string;
  fixHref: string;
  fixLabel: string;
}

const settingsHref = (projectId: string) => `/projects/${encodeURIComponent(projectId)}/settings`;

/**
 * "添加智能体" used to show a disabled button with no explanation. The four
 * server-side facts below are what actually decide readiness; state the first
 * missing one and where to fix it instead of a generic 未就绪.
 */
export function describeAgentReadiness(input: AgentReadinessInput, projectId = ""): AgentReadinessView {
  const settings = settingsHref(projectId);
  if (input.profileCount === 0) {
    return { ready: false, reason: "当前空间还没有执行配置。请先在项目设置中创建执行配置（模型与 Worker），再回来绑定智能员工。",
      fixHref: settings, fixLabel: "打开项目执行配置" };
  }
  if (input.allowedProfileCount === 0) {
    return { ready: false, reason: "空间已有执行配置，但当前项目未放行任何一项。请在项目执行配置白名单中放行后再绑定。",
      fixHref: settings, fixLabel: "调整项目执行配置" };
  }
  if (!input.runnerAvailable) {
    return { ready: false, reason: "执行配置已放行，但当前没有就绪的执行器（Worker），因此不能作为可领取任务的智能员工。",
      fixHref: settings, fixLabel: "检查执行器" };
  }
  if (!input.modelSiteAvailable) {
    return { ready: false, reason: "执行配置已放行且执行器就绪，但该执行配置还没有可用的模型站点，因此不能开始执行。",
      fixHref: settings, fixLabel: "配置模型站点" };
  }
  return { ready: true, reason: "", fixHref: "", fixLabel: "" };
}

export interface AgentReadinessSummary {
  total: number;
  readyCount: number;
  hint: string;
}

/** Summarize candidates with the same server-side facts, so the panel never says only 未就绪. */
export function summarizeAgentReadiness(input: {
  profiles: readonly { id: string; name: string; ready: boolean }[];
  projectAllowsAny: boolean;
  runnerAvailable: boolean;
}): AgentReadinessSummary {
  const total = input.profiles.length;
  const readyCount = input.profiles.filter((profile) => profile.ready).length;
  if (readyCount > 0) return { total, readyCount, hint: "" };
  if (total === 0) return { total, readyCount, hint: "当前空间还没有执行配置；先在项目设置创建执行配置，团队才能绑定智能员工。" };
  if (!input.projectAllowsAny) return { total, readyCount, hint: "当前项目未放行任何执行配置；请在项目执行配置白名单中放行。" };
  if (!input.runnerAvailable) return { total, readyCount, hint: "执行配置已被放行，但还没有就绪的执行器（Worker），暂时不能领取任务。" };
  return { total, readyCount, hint: "执行配置缺少可用模型站点，补齐后才能执行。" };
}
