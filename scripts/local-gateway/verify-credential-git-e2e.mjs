#!/usr/bin/env node
/**
 * U5.1 Worker 按任务取用凭证闭环的真实连接验证。
 *
 * 该脚本不访问任何外部环境：
 * 1. 在本机临时目录创建裸仓库，并用 `git http-backend` 启动一个仅监听回环地址、
 *    要求 HTTP Basic 认证的 Git 服务；
 * 2. 把用户名/密码写入网关本地加密凭证库（SQLite + AES-256-GCM）；
 * 3. 用网关 Worker 会话调用 `/v1/credentials/request` 按任务/Attempt/槽位取用；
 * 4. 仅通过环境变量（GIT_ASKPASS + HT_GIT_*）完成真实 `git clone`，凭据不进命令行；
 * 5. 轮换、撤销、任务结束后再次申请必须失败，并核对审计中不含明文。
 *
 * 运行：node scripts/local-gateway/verify-credential-git-e2e.mjs
 * 前置：pnpm --filter @humanthread/local-gateway build
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const repoRoot = new URL("../../", import.meta.url).pathname;
const dist = (relative) => pathToFileURL(join(repoRoot, "apps/local-gateway/dist", relative)).href;

const { openGatewayDatabase } = await import(dist("persistence/sqlite.js"));
const { createCredentialEncryptionKey } = await import(dist("vault/crypto.js"));
const {
  createCredentialGrantService,
  createSqliteCredentialGrantStore,
  createSqliteWorkerSessionRegistry,
  revokeTaskCredentialAssignment,
  saveTaskCredentialAssignment,
} = await import(dist("vault/grants.js"));
const { createSqliteVaultStore } = await import(dist("vault/store.js"));
const { handleCredentialRequest } = await import(dist("vault/http.js"));

const FIXTURE_USERNAME = "gateway-e2e-user";
const FIXTURE_PASSWORD = `e2e-${Math.random().toString(36).slice(2)}-fixture`;
const ROTATED_PASSWORD = `${FIXTURE_PASSWORD}-v2`;
const COMPANY_ID = "e2e-company";
const PROJECT_ID = "e2e-project";
const TASK_ID = "e2e-task";
const ATTEMPT_ID = "e2e-attempt";
const SLOT_ID = "a".repeat(32);
const WORKER_SESSION_ID = "e2e-worker-session";

const root = await mkdtemp(join(tmpdir(), "humanthread-credential-e2e-"));
const database = await openGatewayDatabase({
  path: join(root, "gateway.db"),
  mode: "single",
  dataDir: root,
});
const masterKey = createCredentialEncryptionKey("e2e-master-key-material-0123456789");
const vault = createSqliteVaultStore(database);
const grants = createCredentialGrantService(createSqliteCredentialGrantStore({
  database,
  vault,
  companyId: COMPANY_ID,
  masterKey,
}));
const sessions = createSqliteWorkerSessionRegistry(database, grants);
const results = {};

try {
  await vault.put({
    companyId: COMPANY_ID,
    projectId: PROJECT_ID,
    name: "HT_GIT_USERNAME",
    purpose: "git",
    plaintext: FIXTURE_USERNAME,
    expectedVersion: null,
    masterKey,
    actorUserId: "e2e-admin",
  });
  await vault.put({
    companyId: COMPANY_ID,
    projectId: PROJECT_ID,
    name: "HT_GIT_SECRET",
    purpose: "git",
    plaintext: FIXTURE_PASSWORD,
    expectedVersion: null,
    masterKey,
    actorUserId: "e2e-admin",
  });
  await saveTaskCredentialAssignment(database, {
    workerSessionId: WORKER_SESSION_ID,
    attemptId: ATTEMPT_ID,
    taskId: TASK_ID,
    projectId: PROJECT_ID,
    slotId: SLOT_ID,
    credentialRequirements: [
      { name: "HT_GIT_USERNAME", purpose: "git", version: 1 },
      { name: "HT_GIT_SECRET", purpose: "git", version: 1 },
    ],
  });
  let token = sessions.issue({
    workerSessionId: WORKER_SESSION_ID,
    attemptId: ATTEMPT_ID,
    taskId: TASK_ID,
    projectId: PROJECT_ID,
    slotId: SLOT_ID,
  }, { ttlMs: 10 * 60_000 });

  const requestGrants = async (credentials) => handleCredentialRequest(
    new Request("http://gateway.local/v1/credentials/request", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ credentials }),
    }),
    {
      authenticateWorker: async (authorization) => {
        const header = typeof authorization === "string" && authorization.startsWith("Bearer ")
          ? authorization.slice("Bearer ".length)
          : "";
        return header ? sessions.authenticate(`Bearer ${header}`, grants) : null;
      },
      requestCredentialGrant: (input) => grants.request(input),
    },
  );

  const first = await requestGrants([
    { name: "HT_GIT_USERNAME", purpose: "git", version: 1 },
    { name: "HT_GIT_SECRET", purpose: "git", version: 1 },
  ]);
  assert.equal(first.status, 200);
  const firstBody = await first.json();
  const granted = new Map(firstBody.grants.map((grant) => [grant.name, grant.value]));
  assert.equal(granted.get("HT_GIT_USERNAME"), FIXTURE_USERNAME);
  assert.equal(granted.get("HT_GIT_SECRET"), FIXTURE_PASSWORD);
  results.gatewayGrant = true;

  // ---- 启动本地需要 Basic 认证的 Git 服务 ----
  const bare = join(root, "repo.git");
  const seed = join(root, "seed");
  await run("git", ["init", "--bare", "--initial-branch=main", bare]);
  await run("git", ["init", "--initial-branch=main", seed]);
  await run("git", ["-C", seed, "config", "user.name", "Gateway E2E"]);
  await run("git", ["-C", seed, "config", "user.email", "gateway-e2e@example.invalid"]);
  await writeFile(join(seed, "README.md"), "credential gateway e2e\n");
  await run("git", ["-C", seed, "add", "README.md"]);
  await run("git", ["-C", seed, "commit", "-m", "seed"]);
  await run("git", ["-C", seed, "push", bare, "main"]);

  const gitServer = await startAuthenticatedGitServer({
    repoRoot: root,
    username: FIXTURE_USERNAME,
    password: FIXTURE_PASSWORD,
  });
  results.gitServer = gitServer.url;

  const askpass = join(root, "askpass.sh");
  await writeFile(askpass, [
    "#!/bin/sh",
    "case \"$1\" in",
    "  *Username*) printf '%s\\n' \"$HT_GIT_USERNAME\" ;;",
    "  *) printf '%s\\n' \"$HT_GIT_SECRET\" ;;",
    "esac",
    "",
  ].join("\n"), { mode: 0o700 });

  const cloneEnvironment = {
    ...process.env,
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: askpass,
    HT_GIT_USERNAME: granted.get("HT_GIT_USERNAME"),
    HT_GIT_SECRET: granted.get("HT_GIT_SECRET"),
  };
  const cloneDir = join(root, "clone");
  await run("git", ["clone", "--quiet", gitServer.url, cloneDir], { env: cloneEnvironment });
  assert.match(await readFile(join(cloneDir, "README.md"), "utf8"), /credential gateway e2e/u);
  results.realGitClone = true;

  // 错误口令必须被同一服务拒绝，证明连接确实经过认证而非匿名。
  await assert.rejects(
    run("git", ["clone", "--quiet", gitServer.url, join(root, "clone-wrong")], {
      env: { ...cloneEnvironment, HT_GIT_SECRET: "wrong-secret" },
    }),
  );
  results.wrongSecretRejected = true;

  // ---- 轮换后旧版本冻结申请必须失败 ----
  await vault.put({
    companyId: COMPANY_ID,
    projectId: PROJECT_ID,
    name: "HT_GIT_SECRET",
    purpose: "git",
    plaintext: ROTATED_PASSWORD,
    expectedVersion: 1,
    masterKey,
    actorUserId: "e2e-admin",
  });
  const staleAfterRotation = await requestGrants([
    { name: "HT_GIT_SECRET", purpose: "git", version: 1 },
  ]);
  assert.equal(staleAfterRotation.status, 409);
  const staleBody = await staleAfterRotation.json();
  assert.match(staleBody.error, /^credential_/u);
  results.rotationInvalidatesOldGrant = true;

  // ---- 撤销后按当前版本申请必须失败 ----
  await vault.revoke({
    companyId: COMPANY_ID,
    projectId: PROJECT_ID,
    name: "HT_GIT_SECRET",
    version: 2,
    actorUserId: "e2e-admin",
  });
  const revoked = await requestGrants([
    { name: "HT_GIT_SECRET", purpose: "git", version: 2 },
  ]);
  assert.ok([403, 409].includes(revoked.status), `revoked request should fail, got ${revoked.status}`);
  results.revocationRejectsNewRequests = true;

  // ---- 任务结束撤销绑定与会话后，旧令牌不可复用 ----
  revokeTaskCredentialAssignment(database, { taskId: TASK_ID });
  sessions.revoke(token);
  const afterRevoke = await requestGrants([
    { name: "HT_GIT_USERNAME", purpose: "git", version: 1 },
  ]);
  assert.equal(afterRevoke.status, 401);
  assert.equal(await sessions.authenticate(`Bearer ${token}`, grants), null);
  results.taskBoundGrantNotReusable = true;

  const audit = await vault.listAudit({
    companyId: COMPANY_ID,
    projectId: PROJECT_ID,
    limit: 50,
  });
  const actions = audit.map((entry) => entry.action);
  assert.ok(actions.includes("granted"));
  assert.ok(actions.includes("denied"));
  assert.ok(actions.includes("rotated"));
  assert.ok(actions.includes("revoked"));
  const auditJson = JSON.stringify(audit);
  assert.ok(!auditJson.includes(FIXTURE_PASSWORD));
  assert.ok(!auditJson.includes(ROTATED_PASSWORD));
  assert.ok(audit.every((entry) => entry.actorDigest === null || /^[a-f0-9]{32}$/u.test(entry.actorDigest)));
  results.auditWithoutValues = true;
  results.auditEntries = audit.length;

  await gitServer.close();
  console.log(JSON.stringify({ ok: true, ...results }, null, 2));
} finally {
  database.close();
  await rm(root, { recursive: true, force: true });
}

async function run(command, args, options = {}) {
  await new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], ...options });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} ${args.join(" ")} failed with ${code}: ${stderr.slice(0, 400)}`));
    });
  });
}

async function startAuthenticatedGitServer({ repoRoot: projectRoot, username, password }) {
  const expected = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
  const server = createServer((request, response) => {
    if (request.headers.authorization !== expected) {
      response.writeHead(401, { "WWW-Authenticate": 'Basic realm="gateway-credential-e2e"' });
      response.end("authentication required");
      return;
    }
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const child = spawn("git", ["http-backend"], {
      env: {
        ...process.env,
        GIT_PROJECT_ROOT: projectRoot,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: url.pathname,
        REQUEST_METHOD: request.method ?? "GET",
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: request.headers["content-type"] ?? "",
        CONTENT_LENGTH: request.headers["content-length"] ?? "",
        REMOTE_USER: username,
        REMOTE_ADDR: "127.0.0.1",
        ...(request.headers["content-encoding"]
          ? { HTTP_CONTENT_ENCODING: request.headers["content-encoding"] }
          : {}),
        ...(request.headers["git-protocol"]
          ? { HTTP_GIT_PROTOCOL: request.headers["git-protocol"] }
          : {}),
      },
    });
    request.pipe(child.stdin);
    let buffer = Buffer.alloc(0);
    let headersParsed = false;
    let status = 200;
    const responseHeaders = {};
    child.stdout.on("data", (chunk) => {
      if (headersParsed) {
        response.write(chunk);
        return;
      }
      buffer = Buffer.concat([buffer, chunk]);
      const separator = buffer.indexOf("\r\n\r\n");
      if (separator === -1) return;
      headersParsed = true;
      const head = buffer.subarray(0, separator).toString("utf8");
      const rest = buffer.subarray(separator + 4);
      for (const line of head.split("\r\n")) {
        if (!line) continue;
        if (line.startsWith("Status:")) {
          status = Number(line.slice("Status:".length).trim().split(" ")[0]);
        } else {
          const index = line.indexOf(":");
          responseHeaders[line.slice(0, index).trim().toLowerCase()] = line.slice(index + 1).trim();
        }
      }
      response.writeHead(status, responseHeaders);
      if (rest.length > 0) response.write(rest);
    });
    child.stdout.on("end", () => response.end());
    child.on("error", () => response.destroy());
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}/repo.git`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
