import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const runtime = "nodejs";

export async function GET(): Promise<Response> {
  const installScript = await readInstaller();
  return new Response(installScript, {
    headers: {
      "content-type": "text/x-shellscript; charset=utf-8",
      "content-disposition": "attachment; filename=install-humanthread-gateway-kubernetes.sh",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

async function readInstaller(): Promise<string> {
  const explicitPath = process.env.HUMANTHREAD_GATEWAY_KUBERNETES_INSTALLER_PATH?.trim();
  const candidates = explicitPath
    ? [explicitPath]
    : [
        join(process.cwd(), "../local-gateway/install/kubernetes/install.sh"),
        join(process.cwd(), "apps/local-gateway/install/kubernetes/install.sh"),
      ];
  for (const path of candidates) {
    try {
      return await readFile(path, "utf8");
    } catch (error) {
      if (!isMissingFile(error)) throw error;
    }
  }
  throw new Error("gateway_kubernetes_installer_unavailable");
}

function isMissingFile(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}
