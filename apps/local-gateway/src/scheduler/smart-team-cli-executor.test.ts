import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSmartTeamCliExecutor } from "./smart-team-cli-executor";

const roots: string[] = [];
async function script(body: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "ht-cli-executor-"));
  roots.push(root);
  const path = join(root, "codex-fixture");
  await writeFile(path, `#!/bin/sh\n${body}\n`, "utf8");
  await chmod(path, 0o755);
  return path;
}
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

const attempt = { attemptId: "a".repeat(32), requestId: "b".repeat(32), attemptNo: 1, leaseGeneration: 1, capabilityVersionId: "c".repeat(32), executionTarget: "local_gateway", objective: "请回答 1+1" };

describe("网关内置 CLI 执行器", () => {
  it("CLI 不存在时不可就绪", async () => {
    const executor = createSmartTeamCliExecutor({ command: "/no/such/codex", model: "gpt-5.6-terra", baseUrl: "https://usapi.mircosoft.cn/v1", apiKey: "fixture-key", workspaceRoot: await mkdtemp(join(tmpdir(), "ht-workspace-")) });
    await expect(executor.ready({ attempt, workerId: "gateway-1" })).resolves.toEqual({ ok: false, reason: "cli_not_found" });
  });

  it("执行 CLI 并生成可校验的产物指纹", async () => {
    const command = await script('for last; do :; done; echo "$OPENAI_BASE_URL|$OPENAI_MODEL|$last"');
    const workspaceRoot = await mkdtemp(join(tmpdir(), "ht-workspace-"));
    const executor = createSmartTeamCliExecutor({ command, model: "gpt-5.6-terra", baseUrl: "https://usapi.mircosoft.cn/v1", apiKey: "fixture-key", workspaceRoot });
    const result = await executor.execute({ attempt, workerId: "gateway-1", leaseGeneration: 1 });
    expect(result.status).toBe("succeeded");
    expect(result.fingerprint).toMatch(/^[a-f0-9]{64}$/u);
    expect(result.artifactVersion).toBe(`sha256:${result.fingerprint}`);
    const artifact = await readFile(join(workspaceRoot, attempt.attemptId, "output.txt"), "utf8");
    expect(artifact).toContain("https://usapi.mircosoft.cn/v1|gpt-5.6-terra|请回答 1+1");
  });

  it("CLI 非零退出返回失败结果，而不是静默成功", async () => {
    const command = await script('echo "upstream failed" >&2; exit 7');
    const workspaceRoot = await mkdtemp(join(tmpdir(), "ht-workspace-"));
    const executor = createSmartTeamCliExecutor({ command, model: "gpt-5.6-terra", baseUrl: "https://usapi.mircosoft.cn/v1", apiKey: "fixture-key", workspaceRoot });
    const result = await executor.execute({ attempt, workerId: "gateway-1", leaseGeneration: 1 });
    expect(result).toMatchObject({ status: "failed" });
    expect(result.fingerprint).toMatch(/^[a-f0-9]{64}$/u);
  });
});
