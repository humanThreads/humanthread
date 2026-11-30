/**
 * 本地调试运行器。
 *
 * 让开发者无需部署即可验证节点行为，复用与 Worker 相同的执行协议契约，
 * 避免「本地跑得好、上线行为不同」。
 *
 * 安全边界：remote_connector 的端点由公司策略下发，本地没有策略环境，
 * 因此拒绝本地直连——否则开发者可以借调试工具把数据发到任意地址。
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { PLUGIN_EXECUTION_PROTOCOL_VERSION, pluginExecutionResultSchema, type PluginExecutionRequest } from "@humanthread/shared";

import { parseManifest } from "./package";

const MANIFEST_PATH = "humanthread-plugin.json";

export type LocalRunResult =
  | { ok: true; result: { status: string; output?: unknown; failure?: unknown }; stdout: string; stderr: string; durationMs: number }
  | { ok: false; code: string; message: string };

function localId(seed: string): string {
  // 协议要求 opaque id，本地用内容摘要派生，保证同一次调试可复现。
  return createHash("sha256").update(seed).digest("hex").slice(0, 32);
}

export async function runPluginNodeLocally(input: {
  directory: string;
  nodeType: string;
  input: unknown;
  config?: unknown;
  timeoutMs?: number;
  /** 允许覆盖入口，默认取 manifest.runtime.entry。 */
  entry?: string;
}): Promise<LocalRunResult> {
  const root = resolve(input.directory);
  let manifest;
  try {
    manifest = parseManifest(await readFile(join(root, MANIFEST_PATH)));
  } catch (error) {
    return {
      ok: false,
      code: "manifest_invalid",
      message: error instanceof Error ? error.message : "manifest 无法解析",
    };
  }

  const node = manifest.nodes.find((candidate) => candidate.nodeType === input.nodeType);
  if (!node) {
    return { ok: false, code: "node_type_not_found", message: `manifest 未声明节点 ${input.nodeType}` };
  }

  // 端点由公司策略下发；本地无策略环境，拒绝直连是刻意的安全约束。
  if (manifest.runtime.kind === "remote_connector") {
    return {
      ok: false,
      code: "remote_connector_requires_provisioned_endpoint",
      message: "remote_connector 的端点由公司策略下发，本地调试不可直连外部地址；请在网关配置策略后通过真实任务验证",
    };
  }
  if (manifest.runtime.kind !== "worker_process") {
    return {
      ok: false,
      code: "runtime_not_locally_runnable",
      message: `runtime.kind=${manifest.runtime.kind} 不支持本地调试`,
    };
  }

  const timeoutMs = Math.min(input.timeoutMs ?? node.resourceRequirements.timeoutMs ?? 15_000, 120_000);
  const now = new Date();
  const request: PluginExecutionRequest = {
    protocolVersion: PLUGIN_EXECUTION_PROTOCOL_VERSION,
    requestId: localId(`request:${manifest.packageId}:${input.nodeType}`),
    attemptId: localId(`attempt:${manifest.packageId}:${Date.now()}`),
    deadlineAt: new Date(now.getTime() + timeoutMs).toISOString(),
    traceId: localId(`trace:${manifest.packageId}:${input.nodeType}`),
    packageId: manifest.packageId,
    version: manifest.version,
    digest: manifest.integrity.digest,
    nodeType: input.nodeType,
    // 本地调试没有项目授权，用固定占位值满足协议形状。
    projectGrantId: localId(`grant:${manifest.packageId}`),
    input: input.input ?? null,
    config: input.config ?? null,
  };

  const entry = input.entry ?? manifest.runtime.entry;
  const startedAt = Date.now();
  return await new Promise<LocalRunResult>((resolveResult) => {
    const child = spawn(process.execPath, [join(root, entry)], {
      cwd: root,
      stdio: ["pipe", "pipe", "pipe"],
      // 不继承父进程环境，避免把本机凭据带进插件进程。
      env: { PATH: process.env.PATH ?? "", NODE_ENV: "development" },
    });
    let stderr = "";
    let buffered = "";
    let settled = false;
    let ready = false;
    const finish = (result: LocalRunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      resolveResult(result);
    };
    const timer = setTimeout(() => {
      finish({ ok: false, code: "plugin_timeout", message: `节点执行超过 ${timeoutMs}ms` });
    }, timeoutMs);

    // 真实协议是 initialize → ready → execute → result 的逐行握手，
    // 直接甩 execute 会让按协议实现的节点无响应，调试结果就会误导开发者。
    const handleLine = (line: string) => {
      let message: { type?: unknown; result?: unknown };
      try {
        message = JSON.parse(line) as { type?: unknown; result?: unknown };
      } catch {
        return;
      }
      if (message.type === "ready" && !ready) {
        ready = true;
        child.stdin.write(`${JSON.stringify({
          type: "execute",
          requestId: request.requestId,
          attemptId: request.attemptId,
          packageId: request.packageId,
          version: request.version,
          digest: request.digest,
          nodeType: request.nodeType,
          input: request.input,
          config: request.config,
          deadlineAt: request.deadlineAt,
        })}\n`);
        return;
      }
      if (message.type === "result") {
        const validated = pluginExecutionResultSchema.safeParse(message.result);
        const durationMs = Date.now() - startedAt;
        if (!validated.success) {
          finish({ ok: false, code: "plugin_result_invalid", message: "节点输出不符合执行结果协议" });
          return;
        }
        finish({ ok: true, result: validated.data, stdout: line, stderr, durationMs });
      }
    };

    child.stdout.on("data", (chunk: Buffer) => {
      buffered += chunk.toString("utf8");
      let index = buffered.indexOf("\n");
      while (index >= 0) {
        const line = buffered.slice(0, index).trim();
        buffered = buffered.slice(index + 1);
        if (line) handleLine(line);
        index = buffered.indexOf("\n");
      }
    });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.on("error", (error) => {
      finish({ ok: false, code: "plugin_spawn_failed", message: error.message });
    });
    child.on("close", (code) => {
      if (settled) return;
      finish({
        ok: false,
        code: ready ? "plugin_no_result" : "plugin_handshake_failed",
        message: ready
          ? `节点未返回 result（exit=${code}）${stderr ? `：${stderr.slice(0, 500)}` : ""}`
          : `节点未完成 initialize 握手（exit=${code}）${stderr ? `：${stderr.slice(0, 500)}` : ""}`,
      });
    });
    // 先发 initialize，等待 ready 后再发 execute。
    child.stdin.write(`${JSON.stringify({ type: "initialize", ...request })}\n`);
  });
}
