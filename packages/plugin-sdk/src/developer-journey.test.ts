import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { initPluginProject, validatePluginProject } from "./project";
import { inspectPluginPackage, packPluginPackage } from "./package";
import { generatePublisherKeyPair, signPluginPackageDigest, verifyPluginPackageDigestSignature } from "./signing";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "ht-dev-journey-"));
  directories.push(directory);
  return directory;
}

/**
 * 第三方开发者的完整上手路径：
 * init → validate → pack → inspect → keygen → sign → 自验签
 *
 * 这条链任何一环失败，生态就无法成立，因此作为回归测试固定下来。
 */
describe("第三方插件开发完整路径", () => {
  for (const runtimeKind of ["worker_process", "remote_connector"] as const) {
    it(`${runtimeKind} 流程全程可走通`, async () => {
      const root = await workspace();
      const project = join(root, "plugin");

      // 1. 生成脚手架
      await initPluginProject({
        directory: project,
        packageId: "io.example.journey",
        displayName: "Journey Plugin",
        nodeType: "io.example.journey.run@1",
        runtimeKind,
      });

      // 2. 脚手架必须开箱即可校验通过，否则开发者第一步就卡住
      const validated = await validatePluginProject({ directory: project });
      expect(validated.packageId).toBe("io.example.journey");

      // 3. 打包
      const archivePath = join(root, "plugin.htplugin");
      const packed = await packPluginPackage({ directory: project, output: archivePath });

      // 4. 刚打完的包必须能被读回（回归：曾因 manifest 重排导致 digest_mismatch）
      const inspected = await inspectPluginPackage(archivePath);
      expect(inspected.digest).toBe(packed.digest);

      // 5. 生成发布者密钥并签名
      const keyPair = generatePublisherKeyPair();
      const signature = signPluginPackageDigest({
        digest: packed.digest,
        privateKeyPem: keyPair.privateKeyPem,
        keyId: "journey-key",
      });

      // 6. 签名可被对应公钥验证
      expect(verifyPluginPackageDigestSignature({
        digest: packed.digest,
        signature,
        publicKeyJwk: keyPair.publicKeyJwk,
      })).toBe(true);

      // 7. 篡改摘要后签名必须失效
      expect(verifyPluginPackageDigestSignature({
        digest: `sha256:${"0".repeat(64)}`,
        signature,
        publicKeyJwk: keyPair.publicKeyJwk,
      })).toBe(false);
    });
  }

  it("remote_connector 脚手架的 manifest 不得包含 baseUrl", async () => {
    const root = await workspace();
    const project = join(root, "plugin");
    await initPluginProject({
      directory: project,
      packageId: "io.example.remote.journey",
      displayName: "Remote Journey",
      nodeType: "io.example.remote.journey.call@1",
      runtimeKind: "remote_connector",
    });
    const manifest = JSON.parse(await readFile(join(project, "humanthread-plugin.json"), "utf8"));
    // 端点只能由公司策略下发；脚手架若写入 baseUrl 会直接校验失败。
    expect(manifest.runtime.kind).toBe("remote_connector");
    expect(manifest.runtime.baseUrl).toBeUndefined();
    expect(manifest.runtime.image).toBeUndefined();
  });
});
