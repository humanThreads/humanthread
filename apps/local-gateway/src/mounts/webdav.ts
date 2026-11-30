/**
 * WebDAV 挂载点后端适配器（设计文档 §6.4：webdev / WebDAV / HTTP）。
 *
 * 语义：
 * - prepare：PROPFIND 校验目标集合存在，缺失时逐级 MKCOL；随后用一次性
 *   PUT 写探针验证集合可写（根只读返回 `mount_backend_read_only`），探针随即删除；
 * - stat：PROPFIND 读取 DAV `quota-available-bytes` / `quota-used-bytes` 换算容量；
 *   服务器不提供配额时明确失败，不把容量当成 0；
 * - health：PROPFIND 深度 0 判断目标集合可达；
 * - cleanup：只释放本地资源，**不删除远端数据**（与 local-fs 的接口语义对齐）。
 *
 * 所有失败都返回带稳定错误码的结果，不向调用方抛裸错；凭据只通过参数注入，
 * 不出现在 URL、错误消息或日志中。
 */
import { randomBytes } from "node:crypto";

import type {
  MountBackendAdapter,
  MountBackendCleanupResult,
  MountBackendFailure,
  MountBackendFailureCode,
  MountBackendHealthResult,
  MountBackendPrepareResult,
  MountBackendStatResult,
} from "./backends";
import {
  isMountError,
  mountError,
  MOUNT_ROOT,
  parseMountCapacity,
  parseMountTargetPath,
  type MountSpec,
} from "./types";

export const DEFAULT_WEBDAV_TIMEOUT_MS = 10_000;

export interface WebdavBackendAdapterOptions {
  /** WebDAV 根地址；可带可写子集合前缀（如 `http://host:5005/home`）。 */
  readonly baseUrl: string;
  readonly username: string;
  readonly password: string;
  /** 可注入 fetch，便于离线/测试替换；默认使用全局 fetch。 */
  readonly fetch?: typeof fetch;
  /** 单次请求超时毫秒数，默认 10 秒。 */
  readonly timeoutMs?: number;
}

const PROPFIND_BODY = '<?xml version="1.0" encoding="utf-8"?>'
  + '<d:propfind xmlns:d="DAV:"><d:prop>'
  + "<d:resourcetype/><d:quota-available-bytes/><d:quota-used-bytes/>"
  + "</d:prop></d:propfind>";

type DavProbe = { readonly status: number; readonly text: string };

export function createWebdavBackendAdapter(options: WebdavBackendAdapterOptions): MountBackendAdapter {
  const baseUrl = assertWebdavBaseUrl(options.baseUrl);
  const username = assertWebdavCredential(options.username, "WebDAV 用户名");
  const password = assertWebdavCredential(options.password, "WebDAV 密码");
  const timeoutMs = assertWebdavTimeout(options.timeoutMs);
  const fetchImpl: typeof fetch = options.fetch ?? globalThis.fetch;
  const authorization = `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`;

  const targetSegments = (spec: MountSpec): string[] => {
    const { projectSlug, mountName } = parseMountTargetPath(spec.targetPath);
    return [MOUNT_ROOT.slice(1), projectSlug, mountName];
  };

  const urlFor = (segments: readonly string[]): URL => {
    const url = new URL(baseUrl.toString());
    const basePath = url.pathname.replace(/\/+$/u, "");
    url.pathname = `${basePath}/${segments.join("/")}`;
    url.search = "";
    url.hash = "";
    return url;
  };

  const discard = async (response: Response): Promise<void> => {
    await response.text().catch(() => "");
  };

  const request = async (
    method: string,
    url: URL,
    init: { body?: string; depth?: string; contentType?: string } = {},
  ): Promise<Response> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetchImpl(url.toString(), {
        method,
        headers: {
          authorization,
          ...(init.depth === undefined ? {} : { depth: init.depth }),
          ...(init.contentType === undefined ? {} : { "content-type": init.contentType }),
        },
        ...(init.body === undefined ? {} : { body: init.body }),
        signal: controller.signal,
      });
    } catch (error) {
      if (controller.signal.aborted) {
        throw new Error(`${method} ${url.pathname} 请求超时（>${timeoutMs}ms）`);
      }
      throw new Error(
        `${method} ${url.pathname} 网络错误：${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      clearTimeout(timer);
    }
  };

  const propfind = async (url: URL): Promise<DavProbe> => {
    const response = await request("PROPFIND", url, { depth: "0", body: PROPFIND_BODY });
    return { status: response.status, text: await response.text().catch(() => "") };
  };

  const collectionExists = (probe: DavProbe): boolean => {
    if (probe.status === 200) return true;
    if (probe.status !== 207) return false;
    return probe.text.trim() === "" || hasSuccessStatus(probe.text);
  };

  const ensureCollections = async (segments: readonly string[]): Promise<MountBackendFailure | null> => {
    for (let index = 0; index < segments.length; index += 1) {
      const collection = urlFor(segments.slice(0, index + 1));
      const response = await request("MKCOL", collection);
      const status = response.status;
      await discard(response);
      if (status === 200 || status === 201 || status === 204) continue;
      if (status === 401) {
        return failure("mount_backend_prepare_failed", `创建 WebDAV 集合返回 401，认证失败：${collection.pathname}`);
      }
      if (status === 403) {
        return failure("mount_backend_read_only", `WebDAV 目标集合不可写（MKCOL 返回 403）：${collection.pathname}`);
      }
      if (status === 405) {
        if (collectionExists(await propfind(collection))) continue;
        return failure("mount_backend_read_only", `WebDAV 目标集合只读，无法创建：${collection.pathname}`);
      }
      return failure("mount_backend_prepare_failed", `创建 WebDAV 集合 ${collection.pathname} 返回 ${status}`);
    }
    return null;
  };

  return {
    kind: "webdav",
    async prepare(spec: MountSpec): Promise<MountBackendPrepareResult> {
      try {
        const segments = targetSegments(spec);
        const target = urlFor(segments);
        const probe = await propfind(target);
        if (probe.status === 401) {
          return failure("mount_backend_prepare_failed", `WebDAV PROPFIND 返回 401，认证失败：${target.pathname}`);
        }
        if (probe.status === 403) {
          return failure("mount_backend_prepare_failed", `WebDAV PROPFIND 返回 403，权限不足：${target.pathname}`);
        }
        if (!collectionExists(probe)) {
          const created = await ensureCollections(segments);
          if (created !== null) return created;
        }
        const writeProbe = new URL(target.toString());
        writeProbe.pathname = `${writeProbe.pathname.replace(/\/+$/u, "")}/.humanthread-probe-${randomBytes(6).toString("hex")}`;
        const put = await request("PUT", writeProbe, {
          body: "humanthread-write-probe",
          contentType: "text/plain; charset=utf-8",
        });
        const putStatus = put.status;
        await discard(put);
        if (putStatus === 401) {
          return failure("mount_backend_prepare_failed", "WebDAV 写探针返回 401，认证失败");
        }
        if (putStatus === 403 || putStatus === 405) {
          return failure(
            "mount_backend_read_only",
            `WebDAV 目标集合只读（写探针返回 ${putStatus}），挂载点必须位于可写集合`,
          );
        }
        if (putStatus !== 200 && putStatus !== 201 && putStatus !== 204) {
          return failure("mount_backend_prepare_failed", `WebDAV 写探针返回 ${putStatus}`);
        }
        try {
          await discard(await request("DELETE", writeProbe));
        } catch {
          // 写探针清理失败不影响挂载准备结果；远端残留可由运维按命名前缀清理。
        }
        return { ok: true, targetPath: spec.targetPath };
      } catch (error) {
        return failureFrom("mount_backend_prepare_failed", error, "prepare");
      }
    },
    async stat(spec: MountSpec): Promise<MountBackendStatResult> {
      try {
        const target = urlFor(targetSegments(spec));
        const probe = await propfind(target);
        if (probe.status === 401) {
          return failure("mount_backend_stat_failed", `WebDAV PROPFIND 返回 401，认证失败：${target.pathname}`);
        }
        if (probe.status === 403) {
          return failure("mount_backend_stat_failed", `WebDAV PROPFIND 返回 403，权限不足：${target.pathname}`);
        }
        if (probe.status === 404 || (probe.status === 207 && !hasSuccessStatus(probe.text))) {
          return failure("mount_backend_stat_failed", `WebDAV 目标集合不存在：${target.pathname}`);
        }
        if (probe.status !== 207 && probe.status !== 200) {
          return failure("mount_backend_stat_failed", `WebDAV PROPFIND 返回 ${probe.status}：${target.pathname}`);
        }
        const quota = readQuota(probe.text);
        if (quota === null) {
          return failure(
            "mount_backend_stat_failed",
            "WebDAV 服务器未提供配额信息（quota-available-bytes / quota-used-bytes），不能把容量当成 0",
          );
        }
        const capacity = parseMountCapacity({
          totalBytes: quota.available + quota.used,
          availableBytes: quota.available,
          usedBytes: quota.used,
        });
        if (capacity === null) {
          return failure("mount_backend_stat_failed", `WebDAV 配额数据异常：${target.pathname}`);
        }
        return { ok: true, capacity };
      } catch (error) {
        return failureFrom("mount_backend_stat_failed", error, "stat");
      }
    },
    async health(spec: MountSpec): Promise<MountBackendHealthResult> {
      try {
        const target = urlFor(targetSegments(spec));
        const probe = await propfind(target);
        return { ok: true, reachable: collectionExists(probe) };
      } catch (error) {
        return failureFrom("mount_backend_health_failed", error, "health");
      }
    },
    async cleanup(spec: MountSpec): Promise<MountBackendCleanupResult> {
      try {
        // 只校验目标路径并释放本地资源；远端数据由远端生命周期管理，绝不在这里删除。
        targetSegments(spec);
        return { ok: true };
      } catch (error) {
        return failureFrom("mount_backend_cleanup_failed", error, "cleanup");
      }
    },
  };
}

function assertWebdavBaseUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw mountError("adapter_not_configured", "WebDAV baseUrl 必须是合法的 http(s) 地址");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw mountError("adapter_not_configured", "WebDAV baseUrl 只支持 http(s) 协议");
  }
  if (url.username || url.password) {
    throw mountError("adapter_not_configured", "WebDAV baseUrl 不得内嵌凭据，凭据只能通过注入参数提供");
  }
  return url;
}

function assertWebdavCredential(value: string, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw mountError("adapter_not_configured", `${label}未配置，WebDAV 挂载需要显式注入凭据`);
  }
  return value;
}

function assertWebdavTimeout(value: number | undefined): number {
  if (value === undefined) return DEFAULT_WEBDAV_TIMEOUT_MS;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw mountError("adapter_not_configured", "WebDAV 请求超时必须是大于 0 的整数毫秒");
  }
  return value;
}

function failure(code: MountBackendFailureCode, message: string): MountBackendFailure {
  return { ok: false, code, message };
}

const PROPAGATED_FAILURE_CODES: ReadonlySet<string> = new Set([
  "mount_path_escape",
  "adapter_not_configured",
  "mount_backend_read_only",
]);

function failureFrom(code: MountBackendFailureCode, error: unknown, operation: string): MountBackendFailure {
  if (isMountError(error) && PROPAGATED_FAILURE_CODES.has(error.code)) {
    return { ok: false, code: error.code as MountBackendFailureCode, message: error.message };
  }
  const detail = error instanceof Error ? error.message : String(error);
  return failure(code, `WebDAV ${operation} 失败：${detail}`);
}

function hasSuccessStatus(xml: string): boolean {
  return /HTTP\/[0-9.]+\s+200/iu.test(xml);
}

function propstatBlocks(xml: string): string[] {
  return xml.split(/<(?:[A-Za-z0-9-]+:)?propstat\b/iu).slice(1);
}

function readNumericProperty(xml: string, name: string): number | null {
  const match = new RegExp(`<(?:[A-Za-z0-9-]+:)?${name}\\b[^>]*>([^<]*)<`, "iu").exec(xml);
  if (!match) return null;
  const raw = (match[1] ?? "").trim();
  if (!raw) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function readQuota(xml: string): { available: number; used: number } | null {
  for (const block of propstatBlocks(xml)) {
    if (!hasSuccessStatus(block)) continue;
    const available = readNumericProperty(block, "quota-available-bytes");
    const used = readNumericProperty(block, "quota-used-bytes");
    if (available !== null && used !== null) return { available, used };
  }
  return null;
}
