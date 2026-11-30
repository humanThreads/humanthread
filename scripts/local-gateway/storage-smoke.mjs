#!/usr/bin/env node
/**
 * 本地网关存储后端一次性烟测（WebDAV）。
 *
 * 只读取环境变量（变量名与仓库 `.env.example` 一致），不读取也不会打印凭据：
 *   HUMANTHREAD_TEST_WEBDAV_URL / HUMANTHREAD_TEST_WEBDAV_USERNAME / HUMANTHREAD_TEST_WEBDAV_PASSWORD
 *
 * 用法：
 *   node scripts/local-gateway/storage-smoke.mjs --dry-run
 *   node --env-file=.env.storage.local scripts/local-gateway/storage-smoke.mjs --live
 *
 * `--dry-run`（默认）只校验配置齐全、URL 合法且未内嵌凭据，不发起网络请求。
 * `--live` 在 WebDAV 根下寻找可写集合（根只读时依次尝试 /home、/android），
 * 用一次性路径 `humanthread-smoke-<timestamp>` 执行 MKCOL → PUT → GET → DELETE，
 * 打印每一步的状态码，结束后清理；不打印用户名、密码或 Authorization。
 *
 * 退出码：0 成功；1 烟测失败；2 参数或配置错误。
 */
import { randomBytes } from "node:crypto";

const ENV = {
  url: "HUMANTHREAD_TEST_WEBDAV_URL",
  username: "HUMANTHREAD_TEST_WEBDAV_USERNAME",
  password: "HUMANTHREAD_TEST_WEBDAV_PASSWORD",
};

const REQUEST_TIMEOUT_MS = 15_000;
const WRITABLE_COLLECTION_CANDIDATES = ["/home", "/android"];

function main(argv) {
  const parsed = parseArgs(argv);
  if (parsed.error) {
    console.error(`storage_smoke_usage_error: ${parsed.error}`);
    printUsage();
    return 2;
  }
  if (parsed.help) {
    printUsage();
    return 0;
  }
  const config = readConfig(process.env);
  if (!config.ok) {
    console.error(`storage_smoke_config_error: ${config.reason}`);
    if (config.missing.length > 0) {
      console.error(`  缺少环境变量：${config.missing.join(", ")}`);
    }
    return 2;
  }
  if (!parsed.live) {
    console.log(`storage-smoke: 配置校验通过（${ENV.url} 可解析且未内嵌凭据，用户名/密码已提供；未打印真实值）`);
    console.log("storage_smoke_dry_run_ok");
    return 0;
  }
  return runLive(config.value);
}

function parseArgs(argv) {
  const options = { live: false, help: false };
  for (const arg of argv) {
    if (arg === "--live") options.live = true;
    else if (arg === "--dry-run") options.live = false;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else return { error: `未知参数 ${arg}` };
  }
  return options;
}

function printUsage() {
  console.log(
    [
      "本地网关存储后端烟测（WebDAV）",
      "",
      "用法：",
      "  node scripts/local-gateway/storage-smoke.mjs [--dry-run|--live]",
      "  node --env-file=.env.storage.local scripts/local-gateway/storage-smoke.mjs --live",
      "",
      "环境变量（只从环境读取，禁止回显）：",
      `  ${ENV.url}       WebDAV 根地址（http(s)）`,
      `  ${ENV.username}  WebDAV 用户名`,
      `  ${ENV.password}  WebDAV 密码`,
      "",
      "默认 --dry-run 只校验配置；--live 会真实创建并清理一次性测试路径。",
    ].join("\n"),
  );
}

function readConfig(env) {
  const missing = Object.values(ENV).filter((name) => {
    const value = env[name];
    return typeof value !== "string" || value.trim() === "";
  });
  if (missing.length > 0) return { ok: false, reason: "WebDAV 配置不完整", missing };
  let url;
  try {
    url = new URL(env[ENV.url].trim());
  } catch {
    return { ok: false, reason: `${ENV.url} 不是合法的 http(s) 地址`, missing: [] };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, reason: `${ENV.url} 只支持 http(s) 协议`, missing: [] };
  }
  if (url.username || url.password) {
    return { ok: false, reason: `${ENV.url} 不得内嵌凭据，请改用独立的用户名/密码变量`, missing: [] };
  }
  return {
    ok: true,
    value: {
      baseUrl: url,
      username: env[ENV.username].trim(),
      password: env[ENV.password],
    },
  };
}

async function runLive(config) {
  const stamp = `${Date.now()}-${randomBytes(3).toString("hex")}`;
  const candidates = buildCollectionCandidates(config.baseUrl);
  let created = null;
  let failure = null;

  for (const candidate of candidates) {
    const collection = appendPath(candidate, `humanthread-smoke-${stamp}`);
    let response;
    try {
      response = await davRequest(config, "MKCOL", collection);
    } catch (error) {
      failure = error instanceof Error ? error.message : "MKCOL 失败";
      logStep("MKCOL", collection.pathname, "network-error");
      continue;
    }
    const status = response.status;
    await discard(response);
    logStep("MKCOL", collection.pathname, status);
    if (status === 200 || status === 201 || status === 204) {
      created = collection;
      break;
    }
    // 根只读会返回 405/403；继续尝试可写子集合。
  }

  if (created === null) {
    console.error(`storage_smoke_live_failed: 未找到可写集合（candidate=${candidates.map((url) => url.pathname).join(",")}）`);
    return 1;
  }

  const payload = `humanthread-storage-smoke-${stamp}`;
  const probeFile = appendPath(created, "probe.txt");
  try {
    let putStatus = 0;
    try {
      const put = await davRequest(config, "PUT", probeFile, {
        body: payload,
        contentType: "text/plain; charset=utf-8",
      });
      putStatus = put.status;
      await discard(put);
      logStep("PUT", probeFile.pathname, putStatus);
      if (![200, 201, 204].includes(putStatus)) failure = `PUT 返回 ${putStatus}`;
    } catch (error) {
      failure = error instanceof Error ? error.message : "PUT 失败";
      logStep("PUT", probeFile.pathname, "network-error");
    }

    if (failure === null) {
      let getStatus = 0;
      try {
        const get = await davRequest(config, "GET", probeFile);
        getStatus = get.status;
        const text = await get.text();
        logStep("GET", probeFile.pathname, getStatus);
        if (getStatus !== 200) failure = `GET 返回 ${getStatus}`;
        else if (text !== payload) failure = "GET 内容与写入内容不一致";
      } catch (error) {
        failure = error instanceof Error ? error.message : "GET 失败";
        logStep("GET", probeFile.pathname, "network-error");
      }
    }

    if (failure === null) {
      try {
        const remove = await davRequest(config, "DELETE", probeFile);
        const removeStatus = remove.status;
        await discard(remove);
        logStep("DELETE", probeFile.pathname, removeStatus);
        if (![200, 204].includes(removeStatus)) failure = `DELETE 文件返回 ${removeStatus}`;
      } catch (error) {
        failure = error instanceof Error ? error.message : "DELETE 失败";
        logStep("DELETE", probeFile.pathname, "network-error");
      }
    }
  } finally {
    await removeCollection(config, created);
  }

  if (failure !== null) {
    console.error(`storage_smoke_live_failed: ${failure}`);
    return 1;
  }
  console.log("storage_smoke_live_ok");
  return 0;
}

async function removeCollection(config, collection) {
  try {
    const remove = await davRequest(config, "DELETE", collection);
    const status = remove.status;
    await discard(remove);
    logStep("DELETE", collection.pathname, status);
  } catch (error) {
    logStep("DELETE", collection.pathname, error instanceof Error ? `${error.name}` : "network-error");
  }
}

function buildCollectionCandidates(baseUrl) {
  const candidates = [new URL(baseUrl.toString())];
  for (const suffix of WRITABLE_COLLECTION_CANDIDATES) {
    const candidate = appendPath(baseUrl, suffix);
    if (!candidates.some((url) => url.pathname === candidate.pathname)) candidates.push(candidate);
  }
  return candidates;
}

function appendPath(baseUrl, suffix) {
  const url = new URL(baseUrl.toString());
  const segments = [url.pathname, suffix]
    .map((part) => part.replace(/^\/+|\/+$/gu, ""))
    .filter((part) => part !== "");
  url.pathname = `/${segments.join("/")}`;
  url.search = "";
  url.hash = "";
  return url;
}

async function davRequest(config, method, url, init = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, {
      method,
      headers: {
        authorization: `Basic ${Buffer.from(`${config.username}:${config.password}`, "utf8").toString("base64")}`,
        ...(init.contentType === undefined ? {} : { "content-type": init.contentType }),
      },
      ...(init.body === undefined ? {} : { body: init.body }),
      signal: controller.signal,
    });
  } catch (error) {
    if (controller.signal.aborted) throw new Error(`${method} ${url.pathname} 请求超时（>${REQUEST_TIMEOUT_MS}ms）`);
    throw new Error(`${method} ${url.pathname} 网络错误：${error instanceof Error ? error.name : "unknown"}`);
  } finally {
    clearTimeout(timer);
  }
}

async function discard(response) {
  await response.arrayBuffer().catch(() => undefined);
}

function logStep(method, path, status) {
  console.log(`${method} ${path} -> ${status}`);
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(`storage_smoke_unexpected_error: ${error instanceof Error ? error.name : "unknown"}`);
  process.exitCode = 1;
}
