export const ONBOARDING_STEPS = [
  { key: "bind", title: "绑定网关注册与公司/HA 组" },
  { key: "environment", title: "检查 CPU、内存、磁盘、端口与时钟" },
  { key: "state-storage", title: "选择状态存储（本地/PVC/共享）" },
  { key: "worker-mounts", title: "配置 Worker 挂载与 /data 后端" },
  { key: "capacity-slots", title: "配置常驻槽位与弹性上限" },
  { key: "model-credentials", title: "配置模型站点与凭证" },
  { key: "probes", title: "执行平台/Worker/模型/存储探针" },
  { key: "ready", title: "就绪并允许接入任务" },
] as const;

export type OnboardingStepKey = (typeof ONBOARDING_STEPS)[number]["key"];

export interface OnboardingState {
  readonly current: OnboardingStepKey;
  readonly completed: readonly OnboardingStepKey[];
  readonly ready: boolean;
}

export function initialOnboardingState(): OnboardingState {
  return { current: "bind", completed: [], ready: false };
}

export type AdvanceResult =
  | { ok: true; state: OnboardingState }
  | { ok: false; code: "onboarding_step_out_of_order" | "onboarding_already_ready" };

export function advanceOnboarding(state: OnboardingState, step: OnboardingStepKey): AdvanceResult {
  if (state.ready) return { ok: false, code: "onboarding_already_ready" };
  if (step !== state.current) return { ok: false, code: "onboarding_step_out_of_order" };
  const completed = [...state.completed, step];
  const index = ONBOARDING_STEPS.findIndex((candidate) => candidate.key === step);
  const next = ONBOARDING_STEPS[index + 1]?.key ?? null;
  return {
    ok: true,
    state: next
      ? { current: next, completed, ready: false }
      : { current: "ready", completed, ready: true },
  };
}

export function onboardingProgress(state: OnboardingState): {
  completed: number;
  total: number;
  ready: boolean;
  current: OnboardingStepKey;
} {
  return {
    completed: state.completed.length,
    total: ONBOARDING_STEPS.length,
    ready: state.ready,
    current: state.current,
  };
}
