import { execFile } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { renderGatewayWorkerSessionFile } from "./session-file";
import type { WorkerRuntimeBackend, WorkerRuntimeStartInput } from "./types";

const execFileAsync = promisify(execFile);

export function createDockerWorkerRuntime(input: {
  image: string;
  dataVolume: string;
  network: string;
  gatewayEndpoint: string;
  run?: (args: readonly string[]) => Promise<{ stdout: string; stderr: string }>;
}): WorkerRuntimeBackend {
  const containerName = (slotId: string) => `humanthread-worker-${slotId}`;
  const execute = input.run ?? (async (args) => {
    const result = await execFileAsync("docker", [...args]);
    return { stdout: result.stdout, stderr: result.stderr };
  });
  return {
    async start({ slotId, imageReference, imageDigest, gatewaySession }: WorkerRuntimeStartInput) {
      if (!gatewaySession) {
        throw new Error("Docker Worker runtime requires a gateway session");
      }
      if (gatewaySession.endpoint !== input.gatewayEndpoint) {
        throw new Error("Docker Worker session endpoint does not match the configured endpoint");
      }
      const image = frozenImage(imageReference, imageDigest, input.image);
      const sessionDirectory = await mkdtemp(join(tmpdir(), "humanthread-worker-session-"));
      const sessionFile = join(sessionDirectory, "session.json");
      let started = false;
      try {
        await writeFile(sessionFile, renderGatewayWorkerSessionFile(gatewaySession), { mode: 0o600, flag: "wx" });
        await chmod(sessionFile, 0o600);
        await execute([
          "create",
          "--name",
          containerName(slotId),
          "--network",
          input.network,
          "--mount",
          `type=volume,source=${input.dataVolume},target=/data`,
          "--env",
          "HT_WORKER_STATE_DIR=/data/.worker-state",
          "--env",
          "HT_PACKS_ROOT=/data/packs",
          "--env",
          "HT_CODEX_TOOLCHAIN_ROOT=/data/toolchains",
          "--env",
          "HT_DSH_TOOLCHAIN_ROOT=/data/toolchains",
          "--env",
          "HT_ENV_CONFIG_ROOT=/data/env",
          "--env",
          "HT_GATEWAY_WORKER_SESSION_FILE=/run/humanthread-gateway-session.json",
          image,
        ]);
        await execute([
          "cp",
          "--archive",
          sessionFile,
          `${containerName(slotId)}:/run/humanthread-gateway-session.json`,
        ]);
        await execute(["start", containerName(slotId)]);
        started = true;
        return { runtimeId: containerName(slotId) };
      } finally {
        await rm(sessionFile, { force: true });
        await rm(sessionDirectory, { recursive: true, force: true });
        if (!started) await execute(["rm", "--force", containerName(slotId)]).catch(() => undefined);
      }
    },
    async restart({ slotId }) {
      await execute(["restart", containerName(slotId)]);
      return { runtimeId: containerName(slotId) };
    },
    async destroy({ slotId }) {
      await execute(["rm", "--force", containerName(slotId)]);
    },
  };
}

function frozenImage(
  imageReference: string | undefined,
  imageDigest: string | undefined,
  fallback: string,
): string {
  if (imageReference === undefined && imageDigest === undefined) return fallback;
  if (!imageReference
    || !imageDigest
    || !/^[^\s]+@sha256:[a-f0-9]{64}$/u.test(imageReference)
    || !imageReference.endsWith(`@${imageDigest}`)) {
    throw new Error("Docker Worker image must use the frozen immutable digest");
  }
  return imageReference;
}
