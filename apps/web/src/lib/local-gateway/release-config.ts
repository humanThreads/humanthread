import { prisma } from "@humanthread/db";
import { z } from "zod";

export const GATEWAY_RELEASE_CONFIG_KEY = "localGatewayReleaseConfig";

const gatewayReleaseConfigSchema = z.object({
  imageReference: z.string().trim().min(1).max(1_024),
  imageDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
  workerImageReference: z.string().trim().min(1).max(1_024),
  workerImageDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
  kubernetesImagePullSecret: z.string().trim().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u).default("harbor-registry"),
  kubernetesStorageClass: z.string().trim().regex(/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/u).optional(),
  kubernetesStorageSize: z.string().trim().regex(/^[1-9][0-9]*(?:Mi|Gi|Ti)$/u).default("20Gi"),
  kubernetesWorkerDataClaim: z.string().trim().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u).default("humanthread-worker-data"),
  kubernetesIngressClass: z.string().trim().regex(/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/u).default("lucky37"),
  kubernetesIngressDomain: z.string().trim().regex(/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])$/u).default("lucky37.cn"),
}).strict().superRefine((config, context) => {
  const match = config.imageReference.match(/@(sha256:[a-f0-9]{64})$/u);
  if (!match || match[1] !== config.imageDigest) {
    context.addIssue({
      code: "custom",
      path: ["imageReference"],
      message: "网关镜像必须使用匹配的不可变 Digest",
    });
  }
  const workerMatch = config.workerImageReference.match(/@(sha256:[a-f0-9]{64})$/u);
  if (!workerMatch || workerMatch[1] !== config.workerImageDigest) {
    context.addIssue({
      code: "custom",
      path: ["workerImageReference"],
      message: "Worker 镜像必须使用匹配的不可变 Digest",
    });
  }
});

export type GatewayReleaseConfig = z.infer<typeof gatewayReleaseConfigSchema>;

interface ReleaseDb {
  siteSetting: {
    findUnique(args: unknown): Promise<{ value: string } | null>;
    upsert?(args: unknown): Promise<unknown>;
  };
  user?: { findUnique(args: unknown): Promise<{ isSiteAdmin: boolean } | null> };
}

export async function getGatewayReleaseConfig(input: {
  db?: Pick<ReleaseDb, "siteSetting">;
} = {}): Promise<GatewayReleaseConfig | null> {
  const db = input.db ?? prisma;
  const row = await db.siteSetting.findUnique({
    where: { key: GATEWAY_RELEASE_CONFIG_KEY },
    select: { value: true },
  });
  if (!row?.value) return null;
  return gatewayReleaseConfigSchema.parse(JSON.parse(row.value));
}

export async function updateGatewayReleaseConfig(input: {
  userId: string;
  config: unknown;
  db?: ReleaseDb;
}): Promise<GatewayReleaseConfig> {
  const db = input.db ?? prisma;
  const user = await db.user?.findUnique({
    where: { id: input.userId },
    select: { isSiteAdmin: true },
  });
  if (!user?.isSiteAdmin) throw new Error("Site administrator permission is required");
  const config = gatewayReleaseConfigSchema.parse(input.config);
  if (!db.siteSetting.upsert) throw new Error("Gateway release settings persistence is unavailable");
  await db.siteSetting.upsert({
    where: { key: GATEWAY_RELEASE_CONFIG_KEY },
    create: { key: GATEWAY_RELEASE_CONFIG_KEY, value: JSON.stringify(config) },
    update: { value: JSON.stringify(config) },
  });
  return config;
}
