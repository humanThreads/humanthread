import { describe, expect, it } from "vitest";

import { renderWorkerDeployment } from "./kubernetes";

/**
 * Worker 日志卷挂载。
 *
 * 背景：设计约定 Worker 把执行日志直写 `/logs/<companyDigest>/<project>/<task>/<attempt>/worker.jsonl`，
 * 但 Worker 的 Deployment 一直只挂 `/data`，日志中心能扫的目录从未被 Worker 写过。
 * 这里锁定：配置了日志卷时 Pod 必须同时挂载 `/logs`（可写），未配置时不挂。
 */

const BASE = {
  slotId: "a".repeat(32),
  namespace: "humanthread-gateway",
  image: `hub.example.cn/worker@sha256:${"b".repeat(64)}`,
  dataClaim: "humanthread-worker-data",
  gatewayEndpoint: "http://humanthread-local-gateway:43180",
  taskPath: "/data/delivery/HT100001/",
  bootstrapSecretName: "humanthread-worker-bootstrap-a",
  sessionFileKey: "session",
};

describe("worker deployment log volume", () => {
  it("mounts a writable /logs claim when one is configured", () => {
    const yaml = renderWorkerDeployment({
      ...BASE,
      logsClaim: "humanthread-gateway-logs",
    });
    expect(yaml).toContain("mountPath: /logs");
    // 日志卷必须可写：Worker 是生产者，不是只读观察者。
    expect(yaml).not.toMatch(/mountPath: \/logs\n\s+readOnly: true/u);
    expect(yaml).toContain("claimName: humanthread-gateway-logs");
    expect(yaml).toContain("HUMANTHREAD_WORKER_LOGS_ROOT");
    // Worker 侧写入器读的是 HT_WORKER_LOGS_ROOT；两个名字都要给，避免镜像内约定漂移。
    expect(yaml).toContain("HT_WORKER_LOGS_ROOT");
    expect(yaml).toContain("/logs");
  });

  it("omits the log volume when no claim is configured", () => {
    const yaml = renderWorkerDeployment({ ...BASE });
    expect(yaml).not.toContain("mountPath: /logs");
    expect(yaml).not.toContain("HUMANTHREAD_WORKER_LOGS_ROOT");
    expect(yaml).not.toContain("HT_WORKER_LOGS_ROOT");
  });

  it("rejects an invalid log claim name instead of emitting broken yaml", () => {
    expect(() => renderWorkerDeployment({
      ...BASE,
      logsClaim: "Not_A_Valid_Claim",
    })).toThrow(/logs claim/u);
  });
});
