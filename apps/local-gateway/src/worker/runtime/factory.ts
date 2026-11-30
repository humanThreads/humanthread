import type { GatewayWorkerRuntimeConfig } from "../../config";
import { createDockerWorkerRuntime } from "./docker";
import { createKubernetesWorkerRuntime } from "./kubernetes";
import type { WorkerRuntimeBackend } from "./types";

export function createConfiguredWorkerRuntime(
  config: GatewayWorkerRuntimeConfig | null | undefined,
  options?: {
    listProjectMounts?: (projectSlug: string) => Promise<readonly {
      targetPath: string;
      writable: boolean;
      volume?: Record<string, unknown>;
    }[]>;
    /** 取槽位长期引导令牌；提供后 Worker 用引导换会话，不再挂载会话 Secret。 */
    bootstrapTokenForSlot?: (slotId: string) => string;
  },
): WorkerRuntimeBackend | null {
  if (!config) return null;
  if (config.kind === "docker") {
    return createDockerWorkerRuntime({
      image: config.image,
      dataVolume: config.dataVolume,
      network: "humanthread-gateway",
      gatewayEndpoint: "http://humanthread-local-gateway:43180",
    });
  }
  return createKubernetesWorkerRuntime({
    namespace: config.namespace,
    image: config.image,
    dataClaim: config.dataClaim,
    ...(config.logsClaim ? { logsClaim: config.logsClaim } : {}),
    ...(config.imagePullSecret ? { imagePullSecret: config.imagePullSecret } : {}),
    gatewayEndpoint: config.gatewayEndpoint,
    ...(options?.listProjectMounts ? { listProjectMounts: options.listProjectMounts } : {}),
    ...(options?.bootstrapTokenForSlot ? { bootstrapTokenForSlot: options.bootstrapTokenForSlot } : {}),
  });
}
