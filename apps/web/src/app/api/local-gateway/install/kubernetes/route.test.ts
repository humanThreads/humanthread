import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { GET } from "./route";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("GET /api/local-gateway/install/kubernetes", () => {
  it("serves the reviewed Kubernetes installer as a non-cacheable shell script", async () => {
    const response = await GET();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/x-shellscript; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-disposition")).toContain("install-humanthread-gateway-kubernetes.sh");
    const body = await response.text();
    expect(body).toContain("HUMANTHREAD_GATEWAY_WORKER_RUNTIME: kubernetes");
    expect(body).toContain("--binding-token-stdin");
    expect(body).toContain("binding_token_ref_not_supported");
    expect(body).toContain("binding_token_in_arguments");
    expect(body).toContain("humanthread_gateway_kubernetes_manifests_rendered");
    expect(body).not.toContain("secretKeyRef");
  });

  it("resolves the traced source-tree installer from the web application directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-web-k8s-installer-"));
    temporaryDirectories.push(root);
    const webDirectory = join(root, "apps", "web");
    const installerDirectory = join(root, "apps", "local-gateway", "install", "kubernetes");
    await mkdir(webDirectory, { recursive: true });
    await mkdir(installerDirectory, { recursive: true });
    await writeFile(join(installerDirectory, "install.sh"), "#!/bin/sh\n# traced kubernetes installer\n", { mode: 0o755 });

    const previous = process.cwd();
    process.chdir(webDirectory);
    try {
      expect(await (await GET()).text()).toContain("traced kubernetes installer");
    } finally {
      process.chdir(previous);
    }
  });

  it("honors an explicit installer path", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-web-k8s-explicit-"));
    temporaryDirectories.push(root);
    const installer = join(root, "install-kubernetes.sh");
    await writeFile(installer, "#!/bin/sh\n# explicit kubernetes installer\n", { mode: 0o700 });
    await chmod(installer, 0o700);
    vi.stubEnv("HUMANTHREAD_GATEWAY_KUBERNETES_INSTALLER_PATH", installer);

    expect(await (await GET()).text()).toContain("explicit kubernetes installer");
  });

  it("fails closed when the reviewed installer is unavailable", async () => {
    vi.stubEnv("HUMANTHREAD_GATEWAY_KUBERNETES_INSTALLER_PATH", "/missing/install-kubernetes.sh");

    await expect(GET()).rejects.toThrow("gateway_kubernetes_installer_unavailable");
  });
});
