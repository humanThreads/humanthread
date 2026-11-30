"use client";

import { useState } from "react";

type ReleaseConfig = {
  imageReference: string;
  imageDigest: string;
  workerImageReference: string;
  workerImageDigest: string;
  kubernetesImagePullSecret: string;
  kubernetesStorageClass?: string | undefined;
  kubernetesStorageSize: string;
  kubernetesWorkerDataClaim: string;
  kubernetesIngressClass?: string;
  kubernetesIngressDomain?: string;
};

export function GatewayReleaseForm({ initial }: { initial: ReleaseConfig | null }) {
  const [imageReference, setImageReference] = useState(initial?.imageReference ?? "");
  const [imageDigest, setImageDigest] = useState(initial?.imageDigest ?? "");
  const [workerImageReference, setWorkerImageReference] = useState(initial?.workerImageReference ?? "");
  const [workerImageDigest, setWorkerImageDigest] = useState(initial?.workerImageDigest ?? "");
  const [kubernetesImagePullSecret, setKubernetesImagePullSecret] = useState(initial?.kubernetesImagePullSecret ?? "harbor-registry");
  const [kubernetesStorageClass, setKubernetesStorageClass] = useState(initial?.kubernetesStorageClass ?? "");
  const [kubernetesStorageSize, setKubernetesStorageSize] = useState(initial?.kubernetesStorageSize ?? "20Gi");
  const [kubernetesWorkerDataClaim, setKubernetesWorkerDataClaim] = useState(initial?.kubernetesWorkerDataClaim ?? "humanthread-worker-data");
  const [kubernetesIngressClass, setKubernetesIngressClass] = useState(initial?.kubernetesIngressClass ?? "lucky37");
  const [kubernetesIngressDomain, setKubernetesIngressDomain] = useState(initial?.kubernetesIngressDomain ?? "lucky37.cn");
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function publish() {
    setNotice(null);
    if (!/^[^@\s]+@sha256:[a-f0-9]{64}$/u.test(imageReference) || !imageReference.endsWith(`@${imageDigest}`)) {
      setNotice("网关镜像引用必须包含与 Digest 完全匹配的不可变 Digest");
      return;
    }
    if (!/^[^@\s]+@sha256:[a-f0-9]{64}$/u.test(workerImageReference) || !workerImageReference.endsWith(`@${workerImageDigest}`)) {
      setNotice("Worker 镜像引用必须包含与 Digest 完全匹配的不可变 Digest");
      return;
    }
    setPending(true);
    try {
      const response = await fetch("/api/settings/local-gateway", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ config: {
          imageReference,
          imageDigest,
          workerImageReference,
          workerImageDigest,
          kubernetesImagePullSecret,
          ...(kubernetesStorageClass.trim() ? { kubernetesStorageClass: kubernetesStorageClass.trim() } : {}),
          kubernetesStorageSize,
          kubernetesWorkerDataClaim,
          kubernetesIngressClass,
          kubernetesIngressDomain,
        } }),
      });
      const payload = await response.json().catch(() => null) as { message?: string } | null;
      if (!response.ok) throw new Error(payload?.message ?? "发布网关安装镜像失败");
      setNotice("网关安装镜像已发布，公司管理员现在可以创建安装命令");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "发布网关安装镜像失败");
    } finally {
      setPending(false);
    }
  }

  function confirmIngressDomain() {
    setNotice(null);
    if (
      !/^[^@\s]+@sha256:[a-f0-9]{64}$/u.test(imageReference.trim())
      || !imageReference.trim().endsWith(`@${imageDigest.trim()}`)
      || !/^[^@\s]+@sha256:[a-f0-9]{64}$/u.test(workerImageReference.trim())
      || !workerImageReference.trim().endsWith(`@${workerImageDigest.trim()}`)
    ) {
      setNotice("镜像引用与 Digest 无效：必须使用匹配的不可变 sha256 Digest");
      return;
    }
    const domain = kubernetesIngressDomain.trim();
    if (!domain) {
      setNotice("Kubernetes 网关域名后缀不能为空");
      return;
    }
    if (!/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])$/u.test(domain) || !domain.includes(".") || domain.includes("..")) {
      setNotice("Kubernetes 网关域名后缀格式无效");
      return;
    }
    const ingressClass = kubernetesIngressClass.trim();
    if (!/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])$/u.test(ingressClass)) {
      setNotice("Kubernetes IngressClass 格式无效");
      return;
    }
    if (initial?.kubernetesIngressDomain !== domain) {
      const confirmed = window.confirm(
        `请确认 ${domain} 已配置通配 DNS：*.${domain} 必须解析到当前 INGRESS_CLASS=${ingressClass} 的 Ingress Controller。未配置时，网关虽然能注册，但无法从浏览器打开。`,
      );
      if (!confirmed) return;
    }
    void publish();
  }

  return <div className="dashboard-settings-form dashboard-settings-form--narrow">
    <label className="dashboard-field dashboard-field--wide">
      <span>网关镜像引用</span>
      <input
        aria-label="网关镜像引用"
        value={imageReference}
        onChange={(event) => setImageReference(event.currentTarget.value)}
        placeholder="registry.internal/humanthread/local-gateway@sha256:..."
        spellCheck={false}
      />
    </label>
    <label className="dashboard-field dashboard-field--wide">
      <span>网关镜像 Digest</span>
      <input
        aria-label="网关镜像 Digest"
        value={imageDigest}
        onChange={(event) => setImageDigest(event.currentTarget.value)}
        placeholder="sha256:..."
        spellCheck={false}
      />
    </label>
    <label className="dashboard-field dashboard-field--wide">
      <span>Worker 镜像引用</span>
      <input
        aria-label="Worker 镜像引用"
        value={workerImageReference}
        onChange={(event) => setWorkerImageReference(event.currentTarget.value)}
        placeholder="registry.internal/humanthread/linux-worker@sha256:..."
        spellCheck={false}
      />
    </label>
    <label className="dashboard-field dashboard-field--wide">
      <span>Worker 镜像 Digest</span>
      <input
        aria-label="Worker 镜像 Digest"
        value={workerImageDigest}
        onChange={(event) => setWorkerImageDigest(event.currentTarget.value)}
        placeholder="sha256:..."
        spellCheck={false}
      />
    </label>
    <label className="dashboard-field dashboard-field--wide">
      <span>Kubernetes 镜像拉取 Secret</span>
      <input
        aria-label="Kubernetes 镜像拉取 Secret"
        value={kubernetesImagePullSecret}
        onChange={(event) => setKubernetesImagePullSecret(event.currentTarget.value)}
        placeholder="harbor-registry"
        spellCheck={false}
      />
    </label>
    <label className="dashboard-field dashboard-field--wide">
      <span>Kubernetes 存储类</span>
      <input
        aria-label="Kubernetes 存储类"
        value={kubernetesStorageClass}
        onChange={(event) => setKubernetesStorageClass(event.currentTarget.value)}
        placeholder="留空使用集群默认存储类"
        spellCheck={false}
      />
    </label>
    <label className="dashboard-field dashboard-field--wide">
      <span>Kubernetes 存储容量</span>
      <input
        aria-label="Kubernetes 存储容量"
        value={kubernetesStorageSize}
        onChange={(event) => setKubernetesStorageSize(event.currentTarget.value)}
        placeholder="20Gi"
        spellCheck={false}
      />
    </label>
    <label className="dashboard-field dashboard-field--wide">
      <span>Worker 数据卷声明</span>
      <input
        aria-label="Worker 数据卷声明"
        value={kubernetesWorkerDataClaim}
        onChange={(event) => setKubernetesWorkerDataClaim(event.currentTarget.value)}
        placeholder="humanthread-worker-data"
        spellCheck={false}
      />
    </label>
    <label className="dashboard-field dashboard-field--wide">
      <span>Kubernetes IngressClass</span>
      <input
        aria-label="Kubernetes IngressClass"
        value={kubernetesIngressClass}
        onChange={(event) => setKubernetesIngressClass(event.currentTarget.value)}
        placeholder="lucky37"
        spellCheck={false}
      />
    </label>
    <label className="dashboard-field dashboard-field--wide">
      <span>Kubernetes 网关域名后缀</span>
      <input
        aria-label="Kubernetes 网关域名后缀"
        value={kubernetesIngressDomain}
        onChange={(event) => setKubernetesIngressDomain(event.currentTarget.value)}
        placeholder="lucky37.cn"
        spellCheck={false}
      />
    </label>
    <div className="dashboard-decision-actions">
      <button
        type="button"
        className="dashboard-primary-button"
        disabled={pending || !imageReference.trim() || !imageDigest.trim() || !workerImageReference.trim() || !workerImageDigest.trim()}
        onClick={confirmIngressDomain}
      >
        {pending ? "发布中" : "发布网关安装镜像"}
      </button>
      {notice ? <span className="dashboard-footnote" role={notice.includes("已发布") ? "status" : "alert"}>{notice}</span> : null}
    </div>
    <p className="dashboard-footnote">只接受不可变 Digest。安装器会在目标主机再次校验 manifest 和制品摘要，不跟随可变标签。</p>
  </div>;
}
