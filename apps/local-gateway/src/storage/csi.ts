/** 集群已安装的 CSI 驱动；由网关发现，用户只选择，不手填驱动名。 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface InstalledCsiDriver {
  name: string;
  backend: "webdav" | "minio" | "other";
}

const WEBDAV_HINTS = ["webdav", "dav"];
const MINIO_HINTS = ["s3", "minio", "object"];

export async function listCsiDrivers(): Promise<InstalledCsiDriver[]> {
  try {
    const { stdout } = await execFileAsync("kubectl", ["get", "csidrivers", "-o", "json"], { timeout: 10_000 });
    const payload = JSON.parse(stdout) as { items?: { metadata?: { name?: string } }[] };
    return (payload.items ?? [])
      .map((item) => item.metadata?.name)
      .filter((name): name is string => typeof name === "string" && name.length > 0)
      .map((name) => ({ name, backend: classify(name) }))
      .sort((left, right) => left.name.localeCompare(right.name));
  } catch {
    return [];
  }
}

export function selectCsiDriver(drivers: readonly InstalledCsiDriver[], kind: "webdav" | "minio-csi"): string | null {
  const wanted = kind === "webdav" ? "webdav" : "minio";
  return drivers.find((driver) => driver.backend === wanted)?.name ?? null;
}

function classify(name: string): InstalledCsiDriver["backend"] {
  const lower = name.toLowerCase();
  if (WEBDAV_HINTS.some((hint) => lower.includes(hint))) return "webdav";
  if (MINIO_HINTS.some((hint) => lower.includes(hint))) return "minio";
  return "other";
}
