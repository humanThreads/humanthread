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

describe("GET /api/local-gateway/install/linux", () => {
  it("serves the reviewed installer as a non-cacheable shell script", async () => {
    const response = await GET();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/x-shellscript; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-disposition")).toContain("install-humanthread-gateway.sh");
    const body = await response.text();
    expect(body).toContain("--binding-token-stdin");
    expect(body).toContain("read -rsp '请粘贴一次性绑定码: ' HT_BINDING_TOKEN");
    expect(body).toContain("binding_token_ref_not_supported");
    expect(body).toContain("binding_token_in_arguments");
    expect(body).toContain("humanthread_gateway_linux_ready");
  });

  it("serves the traced standalone asset when the runtime path is explicit", async () => {
    const previous = process.env.HUMANTHREAD_GATEWAY_INSTALLER_PATH;
    process.env.HUMANTHREAD_GATEWAY_INSTALLER_PATH = new URL(
      "../../../../../../../local-gateway/install/linux/install.sh",
      import.meta.url,
    ).pathname;
    try {
      const response = await GET();
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("--role");
    } finally {
      if (previous === undefined) delete process.env.HUMANTHREAD_GATEWAY_INSTALLER_PATH;
      else process.env.HUMANTHREAD_GATEWAY_INSTALLER_PATH = previous;
    }
  });

  it("resolves the traced asset relative to the standalone server working directory", async () => {
    const standaloneRoot = await fixtureStandalone({ cwd: "root" });
    const previous = process.cwd();
    process.chdir(standaloneRoot);
    try {
      const response = await GET();
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("HUMANTHREAD_GATEWAY_ROLE");
    } finally {
      process.chdir(previous);
    }
  });

  it("resolves the source-tree installer from the web application directory", async () => {
    const sourceRoot = await mkdtemp(join(tmpdir(), "humanthread-web-installer-source-"));
    temporaryDirectories.push(sourceRoot);
    const webDirectory = join(sourceRoot, "apps", "web");
    const installerDirectory = join(sourceRoot, "apps", "local-gateway", "install", "linux");
    await mkdir(webDirectory, { recursive: true });
    await mkdir(installerDirectory, { recursive: true });
    await writeFile(join(installerDirectory, "install.sh"), "#!/bin/sh\n# source installer\n", { mode: 0o755 });

    const previous = process.cwd();
    process.chdir(webDirectory);
    try {
      const response = await GET();
      expect(await response.text()).toContain("source installer");
    } finally {
      process.chdir(previous);
    }
  });

  it("uses an explicit installer path when provided", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-web-installer-explicit-"));
    temporaryDirectories.push(root);
    const installer = join(root, "custom-installer.sh");
    await writeFile(installer, "#!/bin/sh\n# explicit installer\n", { mode: 0o700 });
    await chmod(installer, 0o700);
    vi.stubEnv("HUMANTHREAD_GATEWAY_INSTALLER_PATH", installer);

    expect(await (await GET()).text()).toContain("explicit installer");
  });

  it("fails clearly when no reviewed installer can be found", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-web-installer-missing-"));
    temporaryDirectories.push(root);
    vi.stubEnv("HUMANTHREAD_GATEWAY_INSTALLER_PATH", join(root, "missing.sh"));

    await expect(GET()).rejects.toThrow(/gateway_installer_unavailable/u);
  });
});

async function fixtureStandalone(input: { cwd: "root" | "web" }): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "humanthread-web-installer-standalone-"));
  temporaryDirectories.push(root);
  const installerDirectory = join(root, "apps", "local-gateway", "install", "linux");
  await mkdir(installerDirectory, { recursive: true });
  await writeFile(join(installerDirectory, "install.sh"), "#!/bin/sh\nHUMANTHREAD_GATEWAY_ROLE=leader\n", {
    mode: 0o755,
  });
  return input.cwd === "root" ? root : join(root, "apps", "web");
}
