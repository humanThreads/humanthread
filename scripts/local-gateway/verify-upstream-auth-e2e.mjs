#!/usr/bin/env node
/**
 * 上游鉴权 E2E 证据工具（HT100133 `upstream-auth-e2e`）。
 *
 * 该脚本不访问任何外部环境：
 * 1. 在临时目录创建真实 SQLite 网关库、master key 文件；
 * 2. 启动一个“严格校验鉴权头”的真实 HTTP 上游进程（node:http，非进程内 mock），
 *    OpenAI 兼容协议校验 `authorization: Bearer <预期 Key>`，Anthropic 协议校验
 *    `x-api-key`，鉴权头不匹配返回 401；
 * 3. 使用真实模块写入模型站点/路由/项目绑定，并用真实 Vault（AES-256-GCM）保存上游 Key；
 * 4. 用 `initializeModelRelay` + 真实 `node:http` 网关服务器挂载 Relay，临时 Key
 *    通过真实 HTTP 请求进入 Relay，上游通过真实 `fetch` 访问；
 * 5. 逐条输出 `check=<name> status=passed|failed detail=...`，覆盖有效鉴权、
 *    错误 Key、上游 401 映射、Vault 凭据缺失 fail closed、冻结 Key 越界拒绝、
 *    Anthropic x-api-key、以及响应/日志/数据库不泄漏明文。
 *
 * 运行：node scripts/local-gateway/verify-upstream-auth-e2e.mjs --live
 * 前置：pnpm --filter @humanthread/local-gateway build
 *
 * 安全：所有上游 Key、临时 Key、master key 均为本次运行随机生成或仅存内存；
 * 输出只包含鉴权头 hash 前缀与长度，不打印任何凭据明文。
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const dist = (relativePath) => pathToFileURL(join(repositoryRoot, "apps", "local-gateway", "dist", relativePath)).href;

const argumentsList = process.argv.slice(2);
if (argumentsList.length !== 1 || argumentsList[0] !== "--live") {
  process.stderr.write(`用法：
  node scripts/local-gateway/verify-upstream-auth-e2e.mjs --live

说明：
  该工具只在 --live 下运行，使用本机临时目录与真实 HTTP 上游进程，
  验证网关上游鉴权注入、错误映射与密钥不泄漏；不访问外部网络，
  真实商业 Provider Key 仍为待验证。
`);
  process.exit(2);
}

for (const required of ["bootstrap/model-relay.js", "model/site-store.js", "http/gateway-http.js"]) {
  try {
    await import(dist(required));
  } catch {
    process.stderr.write("缺少 apps/local-gateway/dist，请先运行：\n  pnpm --filter @humanthread/local-gateway build\n");
    process.exit(2);
  }
}

const { loadOrCreateMasterKey, openGatewayDatabase } = await import(dist("persistence/sqlite.js"));
const { createCredentialEncryptionKey } = await import(dist("vault/crypto.js"));
const { createSqliteVaultStore } = await import(dist("vault/store.js"));
const { createSqliteProjectBindingStore } = await import(dist("model/project-bindings.js"));
const { createSqliteModelSiteStore } = await import(dist("model/site-store.js"));
const { createSqliteTemporaryKeyStore, issueTaskModelKey } = await import(dist("model/temporary-key.js"));
const { createSqliteBudgetLedger } = await import(dist("model/budget-ledger.js"));
const { initializeModelRelay } = await import(dist("bootstrap/model-relay.js"));
const { handleGatewayHttpRequest } = await import(dist("http/gateway-http.js"));
const { toWebRequest } = await import(dist("http/node-request.js"));
const { writeWebResponse } = await import(dist("http/node-response.js"));

const COMPANY_ID = "e2e-upstream-company";
const HA_GROUP_ID = "a".repeat(32);
const NODE_ID = "b".repeat(32);
const PROJECT_ID = "e2e-upstream-project";
const PROJECT_ANTHROPIC_ID = "e2e-upstream-project-anthropic";
const PROJECT_MISSING_CREDENTIAL_ID = "e2e-upstream-project-missing-credential";

const secret = (label) => `${label}-${randomBytes(18).toString("hex")}`;
const upstreamKey = (label) => `upstream-key-${label}-${randomBytes(16).toString("hex")}`;
const temporaryKey = () => `htmk_${randomBytes(32).toString("base64url")}`;
const hashPrefix = (value) => createHash("sha256").update(value, "utf8").digest("hex").slice(0, 8);

const expectedKeyA = upstreamKey("primary");
const expectedKeyWrong = upstreamKey("rotated-wrong");
const expectedKeyB = upstreamKey("scope-competitor");
const expectedKeyC = upstreamKey("missing-vault");
const expectedKeyD = upstreamKey("anthropic");
const expectedKeyRotate = upstreamKey("rotate-target");

const root = await mkdtemp(join(tmpdir(), "humanthread-upstream-auth-e2e-"));
const dataDir = join(root, "data");
await mkdir(dataDir, { recursive: true, mode: 0o700 });
const masterKeyFile = await loadOrCreateMasterKey(dataDir);
const masterKey = createCredentialEncryptionKey(Buffer.from(masterKeyFile.bytes));

const database = await openGatewayDatabase({
  path: join(dataDir, "gateway.db"),
  mode: "single",
  dataDir,
});
const vault = createSqliteVaultStore(database);
const bindings = createSqliteProjectBindingStore({
  database,
  scope: { companyId: COMPANY_ID, haGroupId: HA_GROUP_ID, nodeId: NODE_ID },
});
await bindings.replace({
  companyId: COMPANY_ID,
  haGroupId: HA_GROUP_ID,
  projects: [
    { projectId: PROJECT_ID, name: "E2E Upstream Project" },
    { projectId: PROJECT_ANTHROPIC_ID, name: "E2E Anthropic Project" },
    { projectId: PROJECT_MISSING_CREDENTIAL_ID, name: "E2E Missing Credential Project" },
  ],
});
const sites = createSqliteModelSiteStore({
  database,
  vault,
  masterKey,
  scope: { companyId: COMPANY_ID, haGroupId: HA_GROUP_ID, nodeId: NODE_ID },
  resolveProjectHaGroup: (projectId) => bindings.resolveHaGroup(projectId),
});
const temporaryKeys = createSqliteTemporaryKeyStore(database);
const budgetLedger = createSqliteBudgetLedger(database);

/* ---------- 严格上游（真实 HTTP 进程，非 mock） ---------- */

const upstreamRecords = [];
const expectedByPath = new Map([
  ["/v1/responses", { key: expectedKeyA, scheme: "bearer" }],
  ["/v1/messages", { key: expectedKeyD, scheme: "x-api-key" }],
]);

function jsonResponse(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  response.end(body);
}

async function readRequestBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

const upstreamServer = createServer(async (request, response) => {
  const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
  const expected = expectedByPath.get(pathname);
  const authorization = request.headers.authorization;
  const apiKeyHeader = request.headers["x-api-key"];
  const presented = pathname === "/v1/messages"
    ? (typeof apiKeyHeader === "string" ? apiKeyHeader : "")
    : (typeof authorization === "string" ? authorization.replace(/^Bearer\s+/u, "") : "");
  const bodyText = await readRequestBody(request);
  let model;
  try {
    const parsed = JSON.parse(bodyText);
    model = typeof parsed?.model === "string" ? parsed.model : undefined;
  } catch {
    model = undefined;
  }
  const record = {
    path: pathname,
    authScheme: pathname === "/v1/messages" ? "x-api-key" : "bearer",
    authHashPrefix: presented ? hashPrefix(presented) : "none",
    authLength: presented.length,
    expectedMatched: Boolean(expected && presented === expected.key),
    model: model ?? "unknown",
    respondedStatus: 0,
  };
  if (!expected) {
    record.respondedStatus = 404;
    upstreamRecords.push(record);
    jsonResponse(response, 404, { error: { type: "not_found" } });
    return;
  }
  if (presented !== expected.key) {
    record.respondedStatus = 401;
    upstreamRecords.push(record);
    jsonResponse(response, 401, {
      error: { type: "authentication_error", message: "invalid upstream credential" },
    });
    return;
  }
  record.respondedStatus = 200;
  upstreamRecords.push(record);
  if (pathname === "/v1/messages") {
    jsonResponse(response, 200, {
      id: "msg_e2e",
      type: "message",
      role: "assistant",
      model,
      content: [{ type: "text", text: "pong" }],
      usage: { input_tokens: 2, output_tokens: 3 },
    });
    return;
  }
  jsonResponse(response, 200, {
    id: "resp_e2e",
    object: "response",
    status: "completed",
    model,
    output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "pong" }] }],
    usage: { input_tokens: 3, output_tokens: 5 },
  });
});

/* ---------- 真实 HTTP 网关（挂载 Relay） ---------- */

const responseTexts = [];
let currentRelay = null;

const gatewayServer = createServer(async (request, response) => {
  try {
    const webRequest = await toWebRequest(request);
    const webResponse = await handleGatewayHttpRequest(webRequest, {
      modelRelay: currentRelay,
      models: ["e2e-model", "claude-e2e"],
    });
    const responseForLog = webResponse.clone();
    await writeWebResponse(response, webResponse);
    responseTexts.push({
      path: new URL(request.url ?? "/", "http://127.0.0.1").pathname,
      status: responseForLog.status,
      body: await responseForLog.text(),
    });
  } catch {
    if (!response.headersSent) jsonResponse(response, 500, { ok: false, error: "e2e_gateway_handler_failed" });
    else response.end();
  }
});

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

const checks = [];
const printedLines = [];
function printLine(line) {
  printedLines.push(line);
  process.stdout.write(`${line}\n`);
}
async function runCheck(name, operation) {
  try {
    const detail = await operation();
    checks.push({ name, status: "passed" });
    printLine(`check=${name} status=passed detail=${detail}`);
  } catch (error) {
    const code = error && typeof error === "object" && typeof error.code === "string"
      ? error.code
      : "assertion_failed";
    checks.push({ name, status: "failed" });
    printLine(`check=${name} status=failed detail=error_code=${code}`);
    throw error;
  }
}

let gatewayOrigin = "";
let upstreamOrigin = "";

async function requestGateway(pathname, body, token) {
  const response = await fetch(`${gatewayOrigin}${pathname}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let payload = null;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = null;
  }
  return { status: response.status, text, payload };
}

function errorCodeOf(payload) {
  return typeof payload?.error === "string" ? payload.error : "unknown";
}

async function createSite(input) {
  return sites.create({
    projectId: input.projectId,
    name: input.name,
    provider: input.provider,
    protocol: input.protocol,
    endpoint: `${upstreamOrigin}/v1`,
    credentialName: input.credentialName,
    apiKey: input.apiKey,
    models: [{ model: input.model, displayName: input.model }],
    timeoutMs: 5_000,
    maxRetries: 0,
    maxConcurrency: 4,
    priority: input.priority,
    actorUserId: "e2e-upstream-operator",
  });
}

async function issueKey({ taskId, projectId, site, provider, model }) {
  const route = site.routes.find((candidate) => candidate.model === model);
  if (!route) throw new Error("e2e_model_route_missing");
  return issueTaskModelKey({
    taskId,
    companyId: COMPANY_ID,
    gatewayId: NODE_ID,
    haGroupId: HA_GROUP_ID,
    nodeId: NODE_ID,
    projectId,
    siteId: site.siteId,
    routeId: route.routeId,
    routeVersion: route.routeVersion,
    provider,
    model,
    expiresWithTask: true,
  }, temporaryKeys);
}

async function ensureBudget(key) {
  const stored = await temporaryKeys.findActive(key.keyHash);
  if (!stored) throw new Error("e2e_temporary_key_missing");
  await budgetLedger.addBudget({
    taskId: stored.taskId,
    budgetVersion: 1,
    limitMicroUsd: 10_000_000,
  });
}

async function installRelay() {
  const relay = await initializeModelRelay({
    database,
    configFile: null,
    sites,
    vault,
    masterKey,
    companyId: COMPANY_ID,
    haGroupId: HA_GROUP_ID,
    projectIds: [PROJECT_ID, PROJECT_ANTHROPIC_ID, PROJECT_MISSING_CREDENTIAL_ID],
  });
  if (!relay.modelRelay) throw new Error("e2e_model_relay_missing");
  currentRelay = relay.modelRelay;
}

const invalidToken = temporaryKey();

try {
  upstreamOrigin = await listen(upstreamServer);
  gatewayOrigin = await listen(gatewayServer);

  const taskA = "e2e-task-primary";
  const taskMissing = "e2e-task-missing-credential";
  const taskAnthropic = "e2e-task-anthropic";

  const siteA = await createSite({
    projectId: PROJECT_ID,
    name: "E2E Strict Upstream",
    provider: "openai",
    protocol: "openai_responses",
    credentialName: "E2E_UPSTREAM_API_KEY",
    apiKey: expectedKeyA,
    model: "e2e-model",
    priority: 5,
  });
  const keyA = await issueKey({
    taskId: taskA,
    projectId: PROJECT_ID,
    site: siteA,
    provider: "openai",
    model: "e2e-model",
  });
  await ensureBudget(keyA);
  await installRelay();

  await runCheck("valid_key_relay_200_upstream_bearer", async () => {
    const response = await requestGateway("/v1/responses", {
      model: "e2e-model",
      input: "verify upstream auth injection",
    }, keyA.token);
    assert.equal(response.status, 200);
    assert.equal(upstreamRecords.length, 1);
    const record = upstreamRecords[0];
    assert.equal(record.path, "/v1/responses");
    assert.equal(record.authScheme, "bearer");
    assert.equal(record.authHashPrefix, hashPrefix(expectedKeyA));
    assert.equal(record.expectedMatched, true);
    assert.equal(record.model, "e2e-model");
    return `status=200 upstream_calls=1 bearer=matched hash_prefix=${record.authHashPrefix} auth_len=${record.authLength}`;
  });

  await runCheck("invalid_key_rejected_zero_upstream_calls", async () => {
    const callsBefore = upstreamRecords.length;
    const response = await requestGateway("/v1/responses", {
      model: "e2e-model",
      input: "invalid temporary key",
    }, invalidToken);
    assert.equal(response.status, 401);
    assert.equal(errorCodeOf(response.payload), "gateway_model_key_invalid");
    assert.equal(upstreamRecords.length, callsBefore);
    return `status=${response.status} error=${errorCodeOf(response.payload)} upstream_calls_delta=0 total=${upstreamRecords.length}`;
  });

  const siteB = await createSite({
    projectId: PROJECT_ID,
    name: "E2E Scope Competitor",
    provider: "openai",
    protocol: "openai_responses",
    credentialName: "E2E_UPSTREAM_API_KEY_B",
    apiKey: expectedKeyB,
    model: "e2e-model",
    priority: 1,
  });
  assert.ok(siteB.siteId !== siteA.siteId);
  const siteC = await createSite({
    projectId: PROJECT_MISSING_CREDENTIAL_ID,
    name: "E2E Missing Vault Credential",
    provider: "openai",
    protocol: "openai_responses",
    credentialName: "E2E_UPSTREAM_API_KEY_C",
    apiKey: expectedKeyC,
    model: "e2e-model-missing",
    priority: 5,
  });
  await vault.delete({
    companyId: COMPANY_ID,
    projectId: PROJECT_MISSING_CREDENTIAL_ID,
    name: "E2E_UPSTREAM_API_KEY_C",
    actorUserId: "e2e-upstream-operator",
  });
  const siteD = await createSite({
    projectId: PROJECT_ANTHROPIC_ID,
    name: "E2E Anthropic Strict Upstream",
    provider: "anthropic",
    protocol: "anthropic_messages",
    credentialName: "E2E_ANTHROPIC_API_KEY",
    apiKey: expectedKeyD,
    model: "claude-e2e",
    priority: 5,
  });
  const siteE = await createSite({
    projectId: PROJECT_ID,
    name: "E2E Rotation Upstream",
    provider: "openai",
    protocol: "openai_responses",
    credentialName: "E2E_UPSTREAM_ROTATE_KEY",
    apiKey: expectedKeyRotate,
    model: "e2e-rotate-model",
    priority: 5,
  });
  const keyC = await issueKey({
    taskId: taskMissing,
    projectId: PROJECT_MISSING_CREDENTIAL_ID,
    site: siteC,
    provider: "openai",
    model: "e2e-model-missing",
  });
  const keyD = await issueKey({
    taskId: taskAnthropic,
    projectId: PROJECT_ANTHROPIC_ID,
    site: siteD,
    provider: "anthropic",
    model: "claude-e2e",
  });
  await ensureBudget(keyC);
  await ensureBudget(keyD);
  await installRelay();

  await runCheck("frozen_key_scope_mismatch_rejected", async () => {
    assert.ok(siteB.priority < siteA.priority);
    const callsBefore = upstreamRecords.length;
    const response = await requestGateway("/v1/responses", {
      model: "e2e-model",
      input: "frozen key route scope mismatch",
    }, keyA.token);
    assert.equal(response.status, 403);
    assert.equal(errorCodeOf(response.payload), "gateway_model_scope_mismatch");
    assert.equal(upstreamRecords.length, callsBefore);
    return `status=${response.status} error=${errorCodeOf(response.payload)} selected_route=other_site upstream_calls_delta=0 total=${upstreamRecords.length}`;
  });

  await runCheck("vault_credential_missing_fail_closed", async () => {
    const callsBefore = upstreamRecords.length;
    const response = await requestGateway("/v1/responses", {
      model: "e2e-model-missing",
      input: "vault credential deleted",
    }, keyC.token);
    assert.equal(response.status, 503);
    assert.equal(errorCodeOf(response.payload), "gateway_upstream_authentication_unavailable");
    assert.equal(upstreamRecords.length, callsBefore);
    return `status=${response.status} error=${errorCodeOf(response.payload)} upstream_calls_delta=0 total=${upstreamRecords.length}`;
  });

  await runCheck("anthropic_protocol_x_api_key", async () => {
    const callsBefore = upstreamRecords.length;
    const response = await requestGateway("/v1/messages", {
      model: "claude-e2e",
      max_tokens: 16,
      messages: [{ role: "user", content: "verify anthropic auth header" }],
    }, keyD.token);
    assert.equal(response.status, 200);
    assert.equal(upstreamRecords.length, callsBefore + 1);
    const record = upstreamRecords[1];
    assert.equal(record.path, "/v1/messages");
    assert.equal(record.authScheme, "x-api-key");
    assert.equal(record.authHashPrefix, hashPrefix(expectedKeyD));
    assert.equal(record.expectedMatched, true);
    return `status=200 protocol=anthropic auth=x-api-key matched=true hash_prefix=${record.authHashPrefix} auth_len=${record.authLength} upstream_calls_delta=1 total=${upstreamRecords.length}`;
  });

  await runCheck("upstream_401_stable_error", async () => {
    const rotatedSiteE = await sites.rotateCredential({
      siteId: siteE.siteId,
      projectId: PROJECT_ID,
      expectedRevision: siteE.revision,
      apiKey: expectedKeyWrong,
      actorUserId: "e2e-upstream-operator",
    });
    await installRelay();
    const rotatedKey = await issueKey({
      taskId: "e2e-task-rotation",
      projectId: PROJECT_ID,
      site: rotatedSiteE,
      provider: "openai",
      model: "e2e-rotate-model",
    });
    await ensureBudget(rotatedKey);
    const callsBefore = upstreamRecords.length;
    const response = await requestGateway("/v1/responses", {
      model: "e2e-rotate-model",
      input: "upstream rejects rotated credential",
    }, rotatedKey.token);
    assert.equal(response.status, 503);
    assert.equal(errorCodeOf(response.payload), "gateway_upstream_unavailable");
    assert.equal(upstreamRecords.length, callsBefore + 1);
    const record = upstreamRecords[2];
    assert.equal(record.respondedStatus, 401);
    assert.equal(record.expectedMatched, false);
    assert.equal(response.text.includes(expectedKeyWrong), false);
    assert.equal(response.text.includes(expectedKeyRotate), false);
    assert.equal(response.text.includes(expectedKeyA), false);
    return `status=${response.status} error=${errorCodeOf(response.payload)} upstream_status=401 upstream_calls_delta=1 total=${upstreamRecords.length} leaked=0`;
  });

  await runCheck("secrets_not_leaked", async () => {
    const secretValues = [
      expectedKeyA,
      expectedKeyWrong,
      expectedKeyB,
      expectedKeyC,
      expectedKeyD,
      expectedKeyRotate,
      invalidToken,
      keyA.token,
      keyC.token,
      keyD.token,
    ];
    const leaks = [];
    for (const secretValue of secretValues) {
      for (const responseText of responseTexts) {
        if (responseText.body.includes(secretValue)) leaks.push(`response:${responseText.path}`);
      }
      for (const line of printedLines) {
        if (line.includes(secretValue)) leaks.push("stdout");
      }
      const logText = JSON.stringify(upstreamRecords);
      if (logText.includes(secretValue)) leaks.push("upstream_log");
      const entries = await readdir(root, { recursive: true, withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const filePath = join(entry.parentPath ?? root, entry.name);
        const content = await readFile(filePath, "utf8");
        if (content.includes(secretValue)) leaks.push(`file:${relative(root, filePath)}`);
      }
    }
    assert.deepEqual([...new Set(leaks)], []);
    return `responses=${responseTexts.length} log_records=${upstreamRecords.length} secrets_scanned=${secretValues.length} leaked=0`;
  });

  printLine(`upstream_auth_e2e_ok checks=${checks.length} upstream=strict-local-http`);
} catch {
  process.exitCode = 1;
} finally {
  await new Promise((resolve) => upstreamServer.close(resolve));
  await new Promise((resolve) => gatewayServer.close(resolve));
  try {
    database.close({ checkpoint: true });
  } catch {
    // 关闭失败不影响证据输出
  }
  await rm(root, { recursive: true, force: true });
}
