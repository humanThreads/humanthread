import { ONBOARDING_STEPS, type OnboardingStepKey } from "../onboarding/steps";

/**
 * 安装引导页只读视图。安装矩阵、一次性令牌与八步模型来自库实现（HT100146），
 * 但运行时安装状态存储尚未接入，因此除就绪探针能证明的步骤外，一律标记
 * 「未知」而不是冒充已完成。页面不显示、也不读取任何令牌值。
 */
export type InstallMethod = "linux-systemd" | "docker" | "kubernetes" | "offline" | "unknown";

export type InstallStepStatus = "passed" | "blocked" | "pending" | "unknown";

export interface InstallStepView {
  key: OnboardingStepKey;
  title: string;
  index: number;
  status: InstallStepStatus;
  detail: string;
}

export interface InstallTokenDelivery {
  channel: "stdin";
  note: string;
}

export interface InstallConsoleView {
  generatedAt: string;
  method: InstallMethod;
  methodLabel: string;
  methodSource: string;
  ready: boolean;
  readinessStatus: string | null;
  checks: Record<string, string>;
  steps: readonly InstallStepView[];
  tokenDelivery: InstallTokenDelivery;
  dataDir: string;
  logsDir: string;
  errors: readonly string[];
}

export interface InstallConsoleInput {
  dataDir: string;
  logsDir: string;
  workerRuntime: { kind?: string } | null;
  environment?: Record<string, string | undefined>;
  readiness?: { status: string; checks?: Record<string, string> } | undefined;
  mountCount?: number;
  modelSiteCount?: number;
  envConfigKeys?: readonly string[];
  residentSlots?: number;
  now?: () => Date;
}

const METHOD_LABELS: Record<InstallMethod, string> = {
  "linux-systemd": "Linux 原生（systemd）",
  docker: "Docker",
  kubernetes: "Kubernetes（集群内运行）",
  offline: "离线包",
  unknown: "无法判定（未检测到安装方式）",
};

const TOKEN_NOTE = "一次性绑定令牌只经标准输入（stdin）投递，不进入命令行参数、环境变量或日志；本页不显示令牌。";

export function loadInstallConsoleView(input: InstallConsoleInput): InstallConsoleView {
  const environment = input.environment ?? {};
  const { method, source } = detectInstallMethod(environment, input.workerRuntime);
  const readiness = input.readiness;
  const checks = readiness?.checks ?? {};
  const readinessStatus = readiness?.status ?? null;
  const ready = readinessStatus === "ready";
  const steps = ONBOARDING_STEPS.map((step, index): InstallStepView => {
    const base = { key: step.key, title: step.title, index: index + 1 };
    if (step.key === "bind") {
      return {
        ...base,
        status: checks.platform === "passed" ? "passed" : "pending",
        detail: checks.platform === "passed"
          ? "平台注册心跳通过（platform=passed）"
          : "绑定状态由平台注册心跳判定；当前就绪检查未报告 platform=passed",
      };
    }
    if (step.key === "environment") {
      const count = input.envConfigKeys?.length;
      return {
        ...base,
        status: count === undefined ? "unknown" : count > 0 ? "passed" : "pending",
        detail: count === undefined
          ? "运行时安装引导状态未接入：尚未读取环境配置文件"
          : count > 0
            ? `已配置文件：${input.envConfigKeys!.join("、")}`
            : "尚未配置 Maven / npm / pip / worker.env 环境文件",
      };
    }
    if (step.key === "state-storage") {
      return {
        ...base,
        status: checks.storage === "passed" ? "passed" : checks.storage ? "blocked" : "unknown",
        detail: checks.storage === "passed"
          ? "共享存储与数据目录探针通过"
          : checks.storage
            ? `存储探针未通过：storage=${checks.storage}`
            : "等待 /ready 报告 storage 探针",
      };
    }
    if (step.key === "worker-mounts") {
      const count = input.mountCount;
      return {
        ...base,
        status: count === undefined ? "unknown" : count > 0 ? "passed" : "pending",
        detail: count === undefined
          ? "运行时安装引导状态未接入：尚未读取项目挂载"
          : count > 0
            ? `已登记 ${count} 个项目挂载点`
            : "尚未登记项目挂载点；不需要可跳过",
      };
    }
    if (step.key === "capacity-slots") {
      const slots = input.residentSlots;
      return {
        ...base,
        status: slots === undefined ? "unknown" : slots > 0 ? "passed" : "blocked",
        detail: slots === undefined
          ? "运行时安装引导状态未接入：尚未读取槽位容量"
          : slots > 0
            ? `常驻槽位 ${slots} 个，Worker 容量已配置`
            : "未配置常驻槽位，Worker 无法接任务",
      };
    }
    if (step.key === "model-credentials") {
      const count = input.modelSiteCount;
      return {
        ...base,
        status: count === undefined ? "unknown" : count > 0 ? "passed" : "pending",
        detail: count === undefined
          ? "运行时安装引导状态未接入：尚未读取模型站点"
          : count > 0
            ? `已配置 ${count} 个模型站点`
            : "尚未配置模型站点",
      };
    }
    if (step.key === "probes") {
      return {
        ...base,
        status: readinessStatus === "ready"
          ? "passed"
          : readinessStatus === "blocked"
            ? "blocked"
            : "unknown",
        detail: readinessStatus === "ready"
          ? "存储、Worker、平台探针全部通过"
          : readinessStatus === "blocked"
            ? `就绪检查未通过：${failedChecks(checks)}`
            : "运行时安装引导状态未接入：等待 /ready 报告探针结果",
      };
    }
    if (step.key === "ready") {
      return {
        ...base,
        status: ready ? "passed" : readinessStatus === "blocked" ? "blocked" : "unknown",
        detail: ready
          ? "就绪门禁已通过（/ready 返回 ready）"
          : readinessStatus === "blocked"
            ? `被阻塞：${failedChecks(checks)}`
            : "运行时安装引导状态未接入：等待 /ready 报告就绪状态",
      };
    }
    return {
      ...base,
      status: "unknown",
      detail: "运行时安装引导状态未接入；本步骤需由安装器记录，当前页面不判定完成",
    };
  });

  return {
    generatedAt: (input.now ?? (() => new Date()))().toISOString(),
    method,
    methodLabel: METHOD_LABELS[method],
    methodSource: source,
    ready,
    readinessStatus,
    checks,
    steps,
    tokenDelivery: { channel: "stdin", note: TOKEN_NOTE },
    dataDir: input.dataDir,
    logsDir: input.logsDir,
    errors: [],
  };
}

function detectInstallMethod(
  environment: Record<string, string | undefined>,
  workerRuntime: { kind?: string } | null,
): { method: InstallMethod; source: string } {
  const explicit = environment.HUMANTHREAD_GATEWAY_INSTALL_METHOD?.trim().toLowerCase();
  const explicitMethod = normalizeMethod(explicit);
  if (explicitMethod) return { method: explicitMethod, source: "HUMANTHREAD_GATEWAY_INSTALL_METHOD" };
  if (environment.KUBERNETES_SERVICE_HOST?.trim()) {
    return { method: "kubernetes", source: "KUBERNETES_SERVICE_HOST" };
  }
  if (environment.HUMANTHREAD_GATEWAY_OFFLINE_BUNDLE?.trim()) {
    return { method: "offline", source: "HUMANTHREAD_GATEWAY_OFFLINE_BUNDLE" };
  }
  if (environment.INVOCATION_ID?.trim() || environment.JOURNAL_STREAM?.trim()) {
    return { method: "linux-systemd", source: "systemd 运行环境变量" };
  }
  if (workerRuntime?.kind === "docker") {
    return { method: "docker", source: "Worker 运行配置（docker）" };
  }
  return { method: "unknown", source: "未检测到安装方式" };
}

function normalizeMethod(value: string | undefined): InstallMethod | null {
  switch (value) {
    case "linux":
    case "linux-systemd":
    case "systemd":
      return "linux-systemd";
    case "docker":
      return "docker";
    case "kubernetes":
    case "k8s":
      return "kubernetes";
    case "offline":
      return "offline";
    default:
      return null;
  }
}

function failedChecks(checks: Record<string, string>): string {
  const failed = Object.entries(checks)
    .filter(([, value]) => value !== "passed")
    .map(([name, value]) => `${name}_${value}`);
  return failed.length > 0 ? failed.join(", ") : "探针未通过";
}
