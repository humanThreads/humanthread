/** CSI 插件安装：只接受包含 CSIDriver 的 Kubernetes 清单，由管理员显式提交。 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface ManifestValidation {
  ok: boolean;
  code?: string;
  message?: string;
  driverName?: string;
}

export function validateCsiManifest(manifest: string): ManifestValidation {
  const text = manifest.trim();
  if (!text) return { ok: false, code: "plugin_manifest_empty", message: "插件清单不能为空" };
  if (text.length > 512 * 1024) return { ok: false, code: "plugin_manifest_too_large", message: "插件清单超过 512KB" };
  if (!/kind:\s*CSIDriver\b/u.test(text)) {
    return { ok: false, code: "plugin_manifest_not_csi", message: "清单必须包含 kind: CSIDriver" };
  }
  if (/\bkind:\s*(Secret|ClusterRoleBinding|RoleBinding)\b/u.test(text)) {
    return { ok: false, code: "plugin_manifest_forbidden_kind", message: "插件清单不得包含 Secret 或绑定类资源" };
  }
  const images = [...text.matchAll(/^\s*image:\s*['"]?([^\s'"]+)/gmu)].map((match) => match[1]!);
  const external = images.filter((image) => isExternalRegistry(image));
  if (external.length > 0) {
    return {
      ok: false,
      code: "plugin_image_registry_forbidden",
      message: `插件镜像必须使用国内镜像源或内网 Harbor，以下镜像来自外部源：${external.slice(0, 3).join(", ")}`,
    };
  }
  const name = /kind:\s*CSIDriver[\s\S]{0,200}?name:\s*([a-z0-9.-]+)/u.exec(text)?.[1];
  return { ok: true, ...(name ? { driverName: name } : {}) };
}

function isExternalRegistry(image: string): boolean {
  const withoutDigest = image.split("@")[0]!;
  const first = withoutDigest.split("/")[0] ?? "";
  const host = first.includes(".") || first.includes(":") ? first.toLowerCase() : "";
  if (!host) return true; // docker.io 官方镜像默认省略 registry 时，也要求显式国内源
  if (host === "internal.example.com" || host.endsWith(".luckydcms.com")) return false;
  if (host.endsWith(".aliyuncs.com") || host.endsWith(".tencentyun.com") || host.endsWith(".huaweicloud.com")) return false;
  if (host.endsWith(".internal") || host.endsWith(".local")) return false;
  return true;
}

export async function installCsiPlugin(manifest: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = execFile("kubectl", ["apply", "-f", "-"], { timeout: 60_000 }, (error) => {
      if (error) reject(error); else resolve();
    });
    child.stdin?.end(manifest);
  });
}
