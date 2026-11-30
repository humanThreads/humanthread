/** 存储源连通性探测：保存前先证明源可达，避免把不可用配置带进挂载点。 */
import { execFile } from "node:child_process";
import { connect } from "node:net";
import { promisify } from "node:util";

import type { StorageSourceKind } from "./sources";

const execFileAsync = promisify(execFile);

export interface StorageProbeResult {
  ok: boolean;
  status: string;
  detail: string;
  capacityBytes?: number;
}

export async function probeStorageSource(input: {
  kind: StorageSourceKind;
  options: Record<string, string>;
}): Promise<StorageProbeResult> {
  if (input.kind === "pvc") {
    const namespace = input.options.namespace;
    const claim = input.options.claim;
    if (!namespace || !claim) return { ok: false, status: "invalid", detail: "PVC 需要命名空间和 PVC 名称" };
    try {
      const { stdout } = await execFileAsync("kubectl", ["get", "pvc", claim, "-n", namespace, "-o", "json"], { timeout: 15_000 });
      const pvc = JSON.parse(stdout) as { status?: { phase?: string; capacity?: { storage?: string } } };
      const phase = pvc.status?.phase ?? "Unknown";
      return {
        ok: phase === "Bound",
        status: `pvc_${phase.toLowerCase()}`,
        detail: phase === "Bound" ? "PVC 已绑定" : `PVC 状态 ${phase}`,
        ...(() => {
          const bytes = pvc.status?.capacity?.storage ? quantity(pvc.status.capacity.storage) : undefined;
          return bytes === undefined ? {} : { capacityBytes: bytes };
        })(),
      };
    } catch (error) {
      return { ok: false, status: "pvc_probe_failed", detail: error instanceof Error ? error.message.slice(0, 200) : "PVC 查询失败" };
    }
  }
  if (input.kind === "nfs") {
    const server = input.options.server;
    if (!server || !/^[a-zA-Z0-9.-]+$/u.test(server)) return { ok: false, status: "invalid", detail: "NFS 需要合法服务器地址" };
    const reachable = await tcpProbe(server, 2049, 3_000);
    return reachable
      ? { ok: true, status: "nfs_reachable", detail: "NFS 2049 端口可达" }
      : { ok: false, status: "nfs_unreachable", detail: "NFS 2049 端口不可达" };
  }
  if (input.kind === "webdav") {
    const url = input.options.url;
    if (!url || !/^https?:\/\//u.test(url)) return { ok: false, status: "invalid", detail: "WebDAV 需要 http(s) URL" };
    try {
      const authorization = input.options.username && input.options.password
        ? `Basic ${Buffer.from(`${input.options.username}:${input.options.password}`).toString("base64")}`
        : undefined;
      const response = await fetch(url, {
        method: "PROPFIND",
        headers: { depth: "0", ...(authorization ? { authorization } : {}) },
        signal: AbortSignal.timeout(8_000),
      });
      return response.ok || response.status === 207
        ? { ok: true, status: `webdav_${response.status}`, detail: "WebDAV 可访问" }
        : { ok: false, status: `webdav_${response.status}`, detail: `WebDAV 返回 HTTP ${response.status}` };
    } catch (error) {
      return { ok: false, status: "webdav_unreachable", detail: error instanceof Error ? error.message.slice(0, 200) : "WebDAV 不可达" };
    }
  }
  const endpoint = input.options.endpoint;
  if (!endpoint || !/^https?:\/\//u.test(endpoint)) return { ok: false, status: "invalid", detail: "MinIO 需要 http(s) endpoint" };
  try {
    const response = await fetch(new URL("/minio/health/live", endpoint), { signal: AbortSignal.timeout(8_000) });
    return response.ok
      ? { ok: true, status: "minio_healthy", detail: "MinIO 健康检查通过" }
      : { ok: false, status: `minio_${response.status}`, detail: `MinIO 返回 HTTP ${response.status}` };
  } catch (error) {
    return { ok: false, status: "minio_unreachable", detail: error instanceof Error ? error.message.slice(0, 200) : "MinIO 不可达" };
  }
}

function tcpProbe(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const finish = (ok: boolean) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

function quantity(value: string): number | undefined {
  const match = /^(\d+(?:\.\d+)?)(Ki|Mi|Gi|Ti)?$/u.exec(value);
  if (!match) return undefined;
  const multipliers: Record<string, number> = { Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4 };
  const bytes = Math.round(Number(match[1]) * (multipliers[match[2] ?? ""] ?? 1));
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : undefined;
}
