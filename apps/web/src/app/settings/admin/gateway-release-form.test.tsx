// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { GatewayReleaseForm } from "./gateway-release-form";

const DIGEST = `sha256:${"a".repeat(64)}`;
const IMAGE = `registry.internal/humanthread/local-gateway@${DIGEST}`;
const WORKER_DIGEST = `sha256:${"b".repeat(64)}`;
const WORKER_IMAGE = `registry.internal/humanthread/linux-worker@${WORKER_DIGEST}`;

describe("GatewayReleaseForm", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("publishes only a fixed image reference with matching digest", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("confirm", vi.fn(() => true));
    const fetch = vi.fn().mockResolvedValue(Response.json({
      config: {
        imageReference: IMAGE,
        imageDigest: DIGEST,
        workerImageReference: WORKER_IMAGE,
        workerImageDigest: WORKER_DIGEST,
      },
    }));
    vi.stubGlobal("fetch", fetch);
    render(<GatewayReleaseForm initial={null} />);

    await user.type(screen.getByLabelText("网关镜像引用"), IMAGE);
    await user.type(screen.getByLabelText("网关镜像 Digest"), DIGEST);
    await user.type(screen.getByLabelText("Worker 镜像引用"), WORKER_IMAGE);
    await user.type(screen.getByLabelText("Worker 镜像 Digest"), WORKER_DIGEST);
    await user.clear(screen.getByLabelText("Kubernetes 网关域名后缀"));
    await user.type(screen.getByLabelText("Kubernetes 网关域名后缀"), "gateway.example.cn");
    await user.click(screen.getByRole("button", { name: "发布网关安装镜像" }));

    expect(fetch).toHaveBeenCalledWith("/api/settings/local-gateway", expect.objectContaining({
      method: "PUT",
      body: JSON.stringify({ config: {
        imageReference: IMAGE,
        imageDigest: DIGEST,
        workerImageReference: WORKER_IMAGE,
        workerImageDigest: WORKER_DIGEST,
        kubernetesImagePullSecret: "harbor-registry",
        kubernetesStorageSize: "20Gi",
        kubernetesWorkerDataClaim: "humanthread-worker-data",
        kubernetesIngressClass: "lucky37",
        kubernetesIngressDomain: "gateway.example.cn",
      } }),
    }));
    expect((await screen.findByRole("status")).textContent).toContain("已发布");
  });

  it("does not submit a mutable image tag", async () => {
    const user = userEvent.setup();
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    render(<GatewayReleaseForm initial={null} />);

    await user.type(screen.getByLabelText("网关镜像引用"), "registry.internal/gateway:latest");
    await user.type(screen.getByLabelText("网关镜像 Digest"), DIGEST);
    await user.type(screen.getByLabelText("Worker 镜像引用"), WORKER_IMAGE);
    await user.type(screen.getByLabelText("Worker 镜像 Digest"), WORKER_DIGEST);
    await user.click(screen.getByRole("button", { name: "发布网关安装镜像" }));

    expect(fetch).not.toHaveBeenCalled();
    expect((await screen.findByRole("alert")).textContent).toContain("Digest");
  });

  it("validates image references before asking for a DNS domain confirmation", async () => {
    const user = userEvent.setup();
    const fetch = vi.fn();
    const confirm = vi.fn(() => true);
    vi.stubGlobal("fetch", fetch);
    vi.stubGlobal("confirm", confirm);
    render(<GatewayReleaseForm initial={null} />);

    await user.type(screen.getByLabelText("网关镜像引用"), "registry.internal/gateway:latest");
    await user.type(screen.getByLabelText("网关镜像 Digest"), DIGEST);
    await user.type(screen.getByLabelText("Worker 镜像引用"), WORKER_IMAGE);
    await user.type(screen.getByLabelText("Worker 镜像 Digest"), WORKER_DIGEST);
    await user.clear(screen.getByLabelText("Kubernetes 网关域名后缀"));
    await user.type(screen.getByLabelText("Kubernetes 网关域名后缀"), "gateway.example.cn");
    await user.click(screen.getByRole("button", { name: "发布网关安装镜像" }));

    expect(confirm).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect((await screen.findByRole("alert")).textContent).toContain("Digest");
  });
});
