export type GatewayDeploymentMethod = "linux" | "kubernetes";

export interface GatewayInstallCommandInput {
  platformUrl: string;
  companyId: string;
  groupId: string;
  /**
   * 一次性绑定码只用于生成“安装器会从 stdin 读取”的提示，绝不拼进命令串、
   * shell 参数或进程列表；此处保留字段是为了让调用方显式声明它不会落盘。
   */
  bindingToken: string;
  installationId: string;
  role: "leader" | "standby";
  imageReference: string;
  imageDigest: string;
  workerImageReference: string;
  workerImageDigest: string;
  imagePullSecret?: string;
  storageClass?: string;
  storageSize?: string;
  workerDataClaim?: string;
  proxyEnabled?: boolean;
  ingressEnabled?: boolean;
  directEnabled?: boolean;
  ingressClass?: string;
  publicHost?: string;
  tlsSecret?: string;
  publicEndpoint?: string;
  kubernetesNamespace?: string;
}

export const DEFAULT_KUBERNETES_NAMESPACE = "humanthread-gateway";
const KUBERNETES_NAMESPACE_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

export type LinuxGatewayInstallCommandInput = GatewayInstallCommandInput;

interface InstallArgument {
  flag: string;
  value?: string;
}

/**
 * 生成可直接粘贴执行的安装命令。
 *
 * 一次性绑定码**不进入命令串**：命令先以 `read -rsp` 交互式读取绑定码，再通过
 * 管道把绑定码交给安装器的标准输入（`--binding-token-stdin`）。安装器以
 * `mktemp` 下载后执行、结束删除，避免 `curl | bash` 与 stdin 抢同一路输入。
 */
export function buildGatewayInstallCommand(
  input: GatewayInstallCommandInput,
  deploymentMethod: GatewayDeploymentMethod = "linux",
): string {
  const argumentsText = installArguments(input, deploymentMethod)
    .map((argument) => argument.value === undefined
      ? argument.flag
      : `${argument.flag} ${shellQuote(argument.value)}`)
    .join(" ");
  const baseUrl = platformBaseUrl(input.platformUrl);
  const path = deploymentMethod === "kubernetes"
    ? "/api/local-gateway/install/kubernetes"
    : "/api/local-gateway/install/linux";
  const command = [
    // 用 printf + `read -rs` 而不是 bash 专有的 `read -p`，保证粘贴到 bash/zsh 都能静默读取。
    "printf '请粘贴一次性绑定码: '",
    "read -rs HT_BINDING_TOKEN",
    "echo",
    'ht_installer="$(mktemp)"',
    'chmod 600 "$ht_installer"',
    `curl -fsSL '${baseUrl}${path}' -o "$ht_installer"`
      + ' && printf \'%s\\n\' "$HT_BINDING_TOKEN"'
      + ` | bash "$ht_installer" --binding-token-stdin ${argumentsText}`,
    "ht_status=$?",
    'rm -f "$ht_installer"',
    'test "$ht_status" -eq 0',
  ].join("; ");
  if (input.bindingToken && command.includes(input.bindingToken)) {
    throw new Error("安装命令不得包含一次性绑定码");
  }
  return command;
}

export function buildLinuxGatewayInstallCommand(input: LinuxGatewayInstallCommandInput): string {
  return buildGatewayInstallCommand(input, "linux");
}

function installArguments(input: GatewayInstallCommandInput, deploymentMethod: GatewayDeploymentMethod): InstallArgument[] {
  const platformUrl = new URL(input.platformUrl);
  if (platformUrl.protocol !== "https:" || platformUrl.username || platformUrl.password || platformUrl.search || platformUrl.hash) {
    throw new Error("平台 URL 必须是无凭据、查询参数和片段的 HTTPS 地址");
  }
  if (!/^[a-f0-9]{32}$/u.test(input.groupId)) {
    throw new Error("网关组引用必须是 32 位小写十六进制值");
  }
  const digestMatch = input.imageReference.match(/@(sha256:[a-f0-9]{64})$/u);
  if (!digestMatch || digestMatch[1] !== input.imageDigest) {
    throw new Error("网关镜像必须使用匹配的不可变 Digest");
  }
  const workerDigestMatch = input.workerImageReference.match(/@(sha256:[a-f0-9]{64})$/u);
  if (!workerDigestMatch || workerDigestMatch[1] !== input.workerImageDigest) {
    throw new Error("Worker 镜像必须使用匹配的不可变 Digest");
  }
  const argumentsList: InstallArgument[] = [
    { flag: "--platform-url", value: platformUrl.origin },
    { flag: "--company-ref", value: input.companyId },
    { flag: "--ha-group-ref", value: input.groupId },
    { flag: "--installation-id", value: input.installationId },
    { flag: "--role", value: input.role },
    { flag: "--image-reference", value: input.imageReference },
    { flag: "--image-digest", value: input.imageDigest },
    { flag: "--worker-image-reference", value: input.workerImageReference },
    { flag: "--worker-image-digest", value: input.workerImageDigest },
  ];
  if (input.imagePullSecret) argumentsList.push({ flag: "--image-pull-secret", value: input.imagePullSecret });
  if (input.storageClass) argumentsList.push({ flag: "--storage-class", value: input.storageClass });
  if (input.storageSize) argumentsList.push({ flag: "--storage-size", value: input.storageSize });
  if (deploymentMethod === "kubernetes") {
    const kubernetesNamespace = input.kubernetesNamespace ?? DEFAULT_KUBERNETES_NAMESPACE;
    if (!isValidKubernetesNamespace(kubernetesNamespace)) {
      throw new Error("Kubernetes namespace 必须符合 DNS-1123 且不超过 63 个字符");
    }
    argumentsList.push({ flag: "--namespace", value: kubernetesNamespace });
  }
  if (deploymentMethod === "kubernetes") {
    // 共享数据卷由安装器按 HA 组自动命名并创建（humanthread-worker-data-<haGroupId>）。
    // 不再要求用户填写；workerDataClaim 仅为旧调用方保留，不进入命令。
    // 未显式指定存储类时让安装器只读探测集群默认 StorageClass，避免静默生成 Pending PVC。
    if (!input.storageClass) argumentsList.push({ flag: "--detect-storage-class" });
    argumentsList.push({ flag: input.proxyEnabled === false ? "--proxy-disabled" : "--proxy-enabled" });
    if (input.ingressEnabled) {
      if (!input.ingressClass || !input.publicHost) throw new Error("Ingress 模式必须提供 ingressClass 与 publicHost");
      argumentsList.push({ flag: "--ingress-enabled" });
      argumentsList.push({ flag: "--ingress-class", value: input.ingressClass });
      argumentsList.push({ flag: "--public-host", value: input.publicHost });
      if (input.tlsSecret) argumentsList.push({ flag: "--tls-secret", value: input.tlsSecret });
    }
    if (input.directEnabled) argumentsList.push({ flag: "--direct-enabled" });
  }
  if (deploymentMethod === "linux" && input.publicEndpoint) {
    const endpoint = new URL(input.publicEndpoint);
    if (
      (endpoint.protocol !== "https:" && endpoint.protocol !== "http:")
      || endpoint.username
      || endpoint.password
      || endpoint.search
      || endpoint.hash
      || endpoint.pathname !== "/"
      || /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/u.test(endpoint.hostname)
    ) {
      throw new Error("Linux 网关公开入口必须是无凭据、根路径的非回环 HTTP(S) 地址");
    }
    argumentsList.push({ flag: "--public-endpoint", value: endpoint.origin });
  }
  return argumentsList;
}

export function isValidKubernetesNamespace(value: string): boolean {
  return KUBERNETES_NAMESPACE_PATTERN.test(value);
}

function platformBaseUrl(value: string): string {
  const platformUrl = new URL(value);
  if (platformUrl.protocol !== "https:" || platformUrl.username || platformUrl.password || platformUrl.search || platformUrl.hash) {
    throw new Error("平台 URL 必须是无凭据、查询参数和片段的 HTTPS 地址");
  }
  return `${platformUrl.origin}${platformUrl.pathname.replace(/\/$/u, "")}`;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
