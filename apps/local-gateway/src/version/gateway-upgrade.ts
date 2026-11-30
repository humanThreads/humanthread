/** 网关自身升级：只接受不可变镜像引用，改自己的 Deployment 并留审计。 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

import type { GatewayDatabase } from "../persistence/sqlite";

const execFileAsync = promisify(execFile);
const IMMUTABLE_IMAGE = /^[^\s]+@sha256:[a-f0-9]{64}$/u;

export interface GatewayVersionState {
  image: string;
  version: string;
  commit: string | null;
}

export interface GatewayUpgradeRecord {
  upgradeId: string;
  action: "upgrade" | "rollback";
  fromImage: string;
  toImage: string;
  status: "applied" | "failed";
  createdAt: string;
}

export interface GatewayUpgradeService {
  current(): Promise<GatewayVersionState>;
  upgrade(input: { targetImage: string; actorUserId: string }): Promise<GatewayUpgradeRecord>;
  rollback(input: { actorUserId: string }): Promise<GatewayUpgradeRecord>;
  history(limit?: number): readonly GatewayUpgradeRecord[];
}

export function createGatewayUpgradeService(input: {
  database: GatewayDatabase;
  namespace: string;
  deployment: string;
  container: string;
  packageJsonPath?: string;
  run?: (args: readonly string[]) => Promise<{ stdout: string }>;
  now?: () => Date;
}): GatewayUpgradeService {
  const run = input.run ?? (async (args) => {
    const { stdout } = await execFileAsync("kubectl", [...args], { timeout: 30_000 });
    return { stdout };
  });
  const now = input.now ?? (() => new Date());

  const currentImage = async (): Promise<string> => {
    const { stdout } = await run([
      "get", "deployment", input.deployment, "-n", input.namespace,
      "-o", `jsonpath={.spec.template.spec.containers[?(@.name=="${input.container}")].image}`,
    ]);
    const image = stdout.trim();
    if (!image) throw Object.assign(new Error("无法读取网关当前镜像"), { code: "gateway_image_unreadable" });
    return image;
  };

  const applyImage = async (image: string): Promise<void> => {
    await run([
      "set", "image", `deployment/${input.deployment}`,
      `${input.container}=${image}`, "-n", input.namespace,
    ]);
  };

  const record = (entry: Omit<GatewayUpgradeRecord, "upgradeId" | "createdAt">, actorUserId: string): GatewayUpgradeRecord => {
    const upgradeId = createHash("md5").update(`${entry.action}\0${entry.fromImage}\0${entry.toImage}\0${now().toISOString()}`).digest("hex");
    const createdAt = now().toISOString();
    input.database.execute(
      `INSERT INTO gateway_upgrade_audit (upgrade_id, action, from_image, to_image, status, actor_digest, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      upgradeId, entry.action, entry.fromImage, entry.toImage, entry.status,
      createHash("md5").update(`gateway-actor\0${actorUserId}`).digest("hex"), createdAt,
    );
    return { ...entry, upgradeId, createdAt };
  };

  return {
    async current() {
      const image = await currentImage();
      let version = "unknown";
      try {
        const pkg = JSON.parse(await readFile(input.packageJsonPath ?? "/app/package.json", "utf8")) as { version?: string };
        if (typeof pkg.version === "string") version = pkg.version;
      } catch {
        // 本地测试或非容器环境允许读不到 package.json。
      }
      const tag = image.split("@")[0]?.split(":").pop() ?? "";
      const commit = /-([a-f0-9]{8})$/u.exec(tag)?.[1] ?? null;
      return { image, version, commit };
    },
    async upgrade({ targetImage, actorUserId }) {
      if (!IMMUTABLE_IMAGE.test(targetImage)) {
        throw Object.assign(new Error("网关镜像必须使用 repo@sha256:... 的不可变引用"), { code: "gateway_image_not_immutable" });
      }
      const fromImage = await currentImage();
      if (fromImage === targetImage) {
        throw Object.assign(new Error("目标镜像与当前镜像相同"), { code: "gateway_image_unchanged" });
      }
      try {
        await applyImage(targetImage);
      } catch (error) {
        record({ action: "upgrade", fromImage, toImage: targetImage, status: "failed" }, actorUserId);
        throw error;
      }
      return record({ action: "upgrade", fromImage, toImage: targetImage, status: "applied" }, actorUserId);
    },
    async rollback({ actorUserId }) {
      const last = input.database.queryOne(
        "SELECT * FROM gateway_upgrade_audit WHERE action = 'upgrade' AND status = 'applied' ORDER BY created_at DESC LIMIT 1",
      );
      if (!last) throw Object.assign(new Error("没有可回滚的升级记录"), { code: "gateway_rollback_unavailable" });
      const targetImage = String(last.from_image);
      const fromImage = await currentImage();
      await applyImage(targetImage);
      return record({ action: "rollback", fromImage, toImage: targetImage, status: "applied" }, actorUserId);
    },
    history(limit = 10) {
      return input.database.queryAll(
        "SELECT * FROM gateway_upgrade_audit ORDER BY created_at DESC, rowid DESC LIMIT ?",
        limit,
      ).map((row) => ({
        upgradeId: String(row.upgrade_id),
        action: row.action as "upgrade" | "rollback",
        fromImage: String(row.from_image),
        toImage: String(row.to_image),
        status: row.status as "applied" | "failed",
        createdAt: String(row.created_at),
      }));
    },
  };
}
