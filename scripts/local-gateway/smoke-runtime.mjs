import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chmod, mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

import { openGatewayDatabase } from "../../apps/local-gateway/dist/persistence/sqlite.js";

const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-runtime-"));
const dataDir = join(root, "data");
const workerDataRoot = join(root, "worker-data");
const inputTokenDirectory = join(root, "binding-token-input");
const inputTokenFile = join(inputTokenDirectory, "binding-token");
await mkdir(dataDir, { recursive: true, mode: 0o700 });
await mkdir(workerDataRoot, { recursive: true, mode: 0o700 });
await mkdir(inputTokenDirectory, { recursive: true, mode: 0o700 });
const bindingToken = `htgw_${"a".repeat(43)}`;
await writeFile(inputTokenFile, bindingToken, { mode: 0o600 });
await chmod(inputTokenDirectory, 0o500);
const port = 43_181;
const digest = `sha256:${"a".repeat(64)}`;
const companyRef = "company-ref-runtime";
const haGroupRef = "a".repeat(32);
const installationId = "installation-runtime-smoke";
const platform = await startMockPlatform({ companyRef, haGroupRef });
const environment = {
  ...process.env,
  HUMANTHREAD_GATEWAY_PLATFORM_URL: platform.url,
  HUMANTHREAD_GATEWAY_PLATFORM_API_URL: platform.url,
  HUMANTHREAD_GATEWAY_COMPANY_REF: companyRef,
  HUMANTHREAD_GATEWAY_HA_GROUP_REF: haGroupRef,
  HUMANTHREAD_GATEWAY_BINDING_TOKEN_REF: "binding-ref-runtime",
  HUMANTHREAD_GATEWAY_BINDING_TOKEN_FILE: inputTokenFile,
  HUMANTHREAD_GATEWAY_IMAGE_DIGEST: digest,
  HUMANTHREAD_GATEWAY_DATA_DIR: dataDir,
  HUMANTHREAD_GATEWAY_INSTALLATION_ID: installationId,
  HUMANTHREAD_GATEWAY_ROLE: "leader",
  HUMANTHREAD_GATEWAY_PORT: String(port),
  HUMANTHREAD_GATEWAY_WORKER_RUNTIME: "docker",
  HUMANTHREAD_GATEWAY_WORKER_IMAGE: `registry.internal/humanthread/linux-worker@${digest}`,
  HUMANTHREAD_GATEWAY_WORKER_DATA_ROOT: workerDataRoot,
  HUMANTHREAD_GATEWAY_WORKER_DATA_VOLUME: "humanthread-worker-smoke",
  HUMANTHREAD_GATEWAY_WORKER_GATEWAY_ENDPOINT: "http://humanthread-local-gateway:43180",
};

let child;
try {
  const firstDb = await openGatewayDatabase({
    path: join(dataDir, "gateway.db"),
    mode: "single",
    dataDir,
  });
  firstDb.close();

  child = await startGateway(environment);
  await assertHttp(port, "/health", 200);
  const firstReady = await assertHttp(port, "/ready", 200);
  assert.equal(firstReady.status, "ready");
  assert.deepEqual(platform.requests.map((request) => request.path), [
    "/api/gateway/register",
    "/api/gateway/heartbeat",
    "/api/gateway/inventory",
  ]);
  assert.equal(platform.requests[0]?.bindingToken, bindingToken);
  assert.ok(platform.requests.slice(1).every((request) => request.gatewayId === platform.nodeId));
  assert.equal((await stat(inputTokenFile)).isFile(), true);
  await assert.rejects(stat(join(dataDir, "binding-token")), { code: "ENOENT" });

  const unconfiguredModels = await fetch(`http://127.0.0.1:${port}/v1/models`);
  assert.equal(unconfiguredModels.status, 200);
  assert.deepEqual(await unconfiguredModels.json(), { object: "list", data: [] });
  const unconfiguredRelay = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(unconfiguredRelay.status, 503);
  assert.deepEqual(await unconfiguredRelay.json(), {
    ok: false,
    error: "gateway_model_relay_not_configured",
  });
  child.kill("SIGTERM");
  await waitForExit(child);
  child = undefined;

  const db = await openGatewayDatabase({
    path: join(dataDir, "gateway.db"),
    mode: "single",
    dataDir,
  });
  const identity = db.getIdentity();
  assert.match(identity?.nodeId ?? "", /^[a-f0-9]{32}$/u);
  assert.match(identity?.publicKey ?? "", /BEGIN PUBLIC KEY/u);
  assert.doesNotMatch(identity?.encryptedPrivateKey ?? "", /BEGIN PRIVATE KEY/u);
  assert.equal(db.getMeta("platform.nodeId"), platform.nodeId);
  const mode = db.pragma("journal_mode");
  db.close();
  assert.equal(mode, "wal");

  const requestCountBeforeRestart = platform.requests.length;
  await chmod(inputTokenDirectory, 0o700);
  await rm(inputTokenFile);
  await chmod(inputTokenDirectory, 0o500);
  child = await startGateway(environment);
  const ready = await assertHttp(port, "/ready", 200);
  assert.equal(ready.status, "ready");
  assert.equal(platform.registrationCount, 1);
  assert.equal(platform.requests.length, requestCountBeforeRestart + 2);
  assert.deepEqual(platform.requests.slice(requestCountBeforeRestart).map((request) => request.path), [
    "/api/gateway/heartbeat",
    "/api/gateway/inventory",
  ]);
  assert.ok(platform.requests.slice(requestCountBeforeRestart).every((request) => request.gatewayId === platform.nodeId));
  child.kill("SIGTERM");
  await waitForExit(child);
  child = undefined;

  const persisted = await readFile(join(dataDir, "gateway.db"));
  assert.ok(persisted.byteLength > 0);

  const reopened = await openGatewayDatabase({
    path: join(dataDir, "gateway.db"),
    mode: "single",
    dataDir,
  });
  assert.equal(reopened.getIdentity()?.nodeId, identity?.nodeId);
  reopened.close();
  console.log("local_gateway_runtime_smoke_ok");
} finally {
  if (child) {
    child.kill("SIGTERM");
    await waitForExit(child).catch(() => {});
  }
  await platform.close();
  await chmod(inputTokenDirectory, 0o700).catch(() => undefined);
  await rm(root, { recursive: true, force: true });
}

async function startGateway(env) {
  const child = spawn(process.execPath, ["apps/local-gateway/dist/index.js"], {
    cwd: process.cwd(),
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const output = [];
  child.stdout.on("data", (chunk) => output.push(String(chunk)));
  child.stderr.on("data", (chunk) => output.push(String(chunk)));
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      await assertHttp(port, "/health", 200);
      return child;
    } catch {
      if (child.exitCode !== null) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error(`Local gateway did not start: ${output.join("").slice(0, 500)}`);
}

async function startMockPlatform(input) {
  const requests = [];
  let registrationCount = 0;
  const nodeId = "b".repeat(32);
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    requests.push({
      path,
      gatewayId: request.headers["x-gateway-id"],
      sequence: request.headers["x-gateway-sequence"],
      bindingToken: request.headers["x-gateway-binding-token"],
      body: rawBody ? JSON.parse(rawBody) : null,
    });
    if (path === "/api/gateway/register") {
      registrationCount += 1;
      const body = JSON.parse(rawBody);
      if (request.headers["x-gateway-binding-token"] !== bindingToken
        || body.companyId !== input.companyRef
        || body.haGroupId !== input.haGroupRef
        || body.installationId !== installationId
        || body.role !== "leader") {
        sendJson(response, 401, { ok: false, errorCode: "binding_token_invalid" });
        return;
      }
      sendJson(response, 200, {
        ok: true,
        result: { nodeId, haGroupId: input.haGroupRef, registeredAt: new Date().toISOString() },
      });
      return;
    }
    if (path === "/api/gateway/heartbeat") {
      sendJson(response, 200, {
        ok: true,
        result: { gatewayId: nodeId, status: "online", epoch: 1, observedAt: new Date().toISOString() },
      });
      return;
    }
    if (path === "/api/gateway/inventory") {
      sendJson(response, 200, { ok: true, result: { applied: 1 } });
      return;
    }
    sendJson(response, 404, { ok: false, errorCode: "not_found" });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    url: `http://127.0.0.1:${address.port}`,
    nodeId,
    requests,
    get registrationCount() { return registrationCount; },
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

function sendJson(response, status, body) {
  const payload = Buffer.from(JSON.stringify(body));
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(payload.byteLength),
  });
  response.end(payload);
}

async function assertHttp(port, path, status) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`);
  assert.equal(response.status, status);
  return response.json();
}

async function waitForExit(child) {
  if (child.exitCode !== null) return;
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Local gateway did not exit")), 5_000);
    child.once("exit", () => {
      clearTimeout(timeout);
      resolve();
    });
  });
}
