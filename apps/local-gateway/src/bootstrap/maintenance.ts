import { readFile } from "node:fs/promises";

export interface MaintenanceInput {
  mode: "normal" | "blocked";
  reason?: string;
}

export async function readKubernetesMaintenance(serviceAccountDir: string): Promise<MaintenanceInput> {
  const namespace = (await readOptional(serviceAccountDir, "namespace")).trim();
  const token = (await readOptional(serviceAccountDir, "token")).trim();
  if (!namespace || !token) return { mode: "normal" };

  const response = await fetch(
    "https://kubernetes.default.svc/apis/apps/v1/namespaces/"
      + `${encodeURIComponent(namespace)}/deployments/humanthread-local-gateway`,
    {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      signal: AbortSignal.timeout(2_000),
    },
  );
  if (!response.ok) return { mode: "normal" };
  const deployment = await response.json() as {
    metadata?: { annotations?: Record<string, string> };
  };
  const annotation = deployment.metadata?.annotations?.["humanthread.io/storage-maintenance"];
  return annotation === "blocked"
    ? { mode: "blocked", reason: "storage:storage_maintenance" }
    : { mode: "normal" };
}

export function applyMaintenance(
  report: import("./readiness").ReadinessReport,
  maintenance: MaintenanceInput,
): import("./readiness").ReadinessReport {
  if (maintenance.mode !== "blocked") return report;
  return {
    status: "blocked",
    checks: {
      storage: "failed",
      worker: "not_run",
    },
    reason: maintenance.reason ?? "storage:storage_maintenance",
  };
}

async function readOptional(directory: string, name: string): Promise<string> {
  try {
    return await readFile(`${directory}/${name}`, "utf8");
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return "";
    throw error;
  }
}
