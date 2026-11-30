/**
 * U10：插件安装/卸载/回滚状态机与任务级沙箱。
 *
 * 状态机只接受合法迁移；离线插件包在安装前解包校验路径、重复条目与大小。
 * 插件进程只拿到任务级显式环境与授权网络，绝不继承父进程环境或长期凭证。
 */
import { createHash } from "node:crypto";

export interface PluginArchiveEntry {
  readonly path: string;
  readonly content: string | Uint8Array;
}

export interface PluginArchive {
  readonly digest: string;
  readonly entries: readonly PluginArchiveEntry[];
}

export type PluginInstallStatus = "installed" | "uninstalled";

export interface InstalledPluginRecord {
  readonly pluginId: string;
  readonly version: string;
  readonly digest: string;
  readonly status: PluginInstallStatus;
  readonly installedAt: string;
  readonly previous?: { readonly version: string; readonly digest: string } | undefined;
}

export type PluginInstallAuditAction = "installed" | "uninstalled" | "rolled_back" | "sandbox_started";

export interface PluginInstallAuditEntry {
  readonly action: PluginInstallAuditAction;
  readonly pluginId: string;
  readonly version: string;
  readonly at: string;
}

export interface StartPluginSandboxInput {
  readonly pluginId: string;
  readonly taskId: string;
  /** 仅用于证明不会被继承；实现不会读取或复制该对象。 */
  readonly parentEnv?: Record<string, string> | undefined;
  /** 任务级显式注入的环境变量。 */
  readonly taskEnv?: Record<string, string> | undefined;
  readonly requestedHosts?: readonly string[] | undefined;
  readonly allowedHosts?: readonly string[] | undefined;
}

export interface PluginTaskSandbox {
  readonly pluginId: string;
  readonly taskId: string;
  readonly env: Readonly<Record<string, string>>;
  readonly network: { readonly mode: "none" | "allowlisted"; readonly hosts: readonly string[] };
  readonly startedAt: string;
}

export interface PluginInstallerOptions {
  readonly now?: Date | (() => Date) | undefined;
  readonly recordAudit?: ((entry: PluginInstallAuditEntry) => void) | undefined;
  readonly maxArchiveEntries?: number | undefined;
  readonly maxArchiveBytes?: number | undefined;
}

export interface InstallPluginInput {
  readonly pluginId: string;
  readonly version: string;
  readonly digest: string;
  readonly archive: PluginArchive;
}

export interface PluginInstaller {
  install(input: InstallPluginInput): InstalledPluginRecord;
  uninstall(pluginId: string, input: { readonly reason: string }): InstalledPluginRecord;
  rollback(pluginId: string, input: { readonly reason?: string | undefined }): InstalledPluginRecord;
  get(pluginId: string): InstalledPluginRecord | null;
  list(): readonly InstalledPluginRecord[];
  auditLog(): readonly PluginInstallAuditEntry[];
  startTaskSandbox(input: StartPluginSandboxInput): PluginTaskSandbox;
}

const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/u;
const MANIFEST_PATH = "humanthread-plugin.json";
const DEFAULT_MAX_ARCHIVE_ENTRIES = 2_000;
const DEFAULT_MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
const FORBIDDEN_ENV_KEY_PATTERN = /(?:TOKEN|SECRET|PASSWORD|CREDENTIAL|PRIVATE_?KEY|API_?KEY|DSN|DATABASE_URL)/iu;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u;

export function pluginError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

export function isPluginError(error: unknown, code?: string): error is Error & { code: string } {
  if (!(error instanceof Error) || typeof (error as { code?: unknown }).code !== "string") return false;
  return code === undefined || (error as Error & { code: string }).code === code;
}

/**
 * 解包校验：拒绝绝对路径、`..` 越界、反斜杠、控制字符、重复条目和超限包。
 * 插件包必须包含根目录清单文件。
 */
export function assertSafeArchiveEntries(
  entries: readonly PluginArchiveEntry[],
  options: Pick<PluginInstallerOptions, "maxArchiveEntries" | "maxArchiveBytes"> = {},
): void {
  const maxEntries = options.maxArchiveEntries ?? DEFAULT_MAX_ARCHIVE_ENTRIES;
  const maxBytes = options.maxArchiveBytes ?? DEFAULT_MAX_ARCHIVE_BYTES;
  if (!Array.isArray(entries) || entries.length === 0) {
    throw pluginError("plugin_archive_invalid", "插件包为空");
  }
  if (entries.length > maxEntries) {
    throw pluginError("plugin_archive_invalid", `插件包条目超过上限：${entries.length} > ${maxEntries}`);
  }
  const seen = new Set<string>();
  let byteSize = 0;
  for (const entry of entries) {
    if (entry === null || typeof entry !== "object" || typeof entry.path !== "string") {
      throw pluginError("plugin_archive_invalid", "插件包条目缺少合法路径");
    }
    const path = entry.path;
    if (path.length === 0 || path.length > 512
      || path.startsWith("/")
      || path.includes("\\")
      || /[\0-\x1f\x7f]/u.test(path)
      || path.split("/").some((segment: string) => segment === "" || segment === "." || segment === "..")) {
      throw pluginError("plugin_archive_invalid", `插件包路径越界或非法：${path}`);
    }
    if (seen.has(path)) {
      throw pluginError("plugin_archive_invalid", `插件包存在重复条目：${path}`);
    }
    seen.add(path);
    if (typeof entry.content === "string") {
      byteSize += Buffer.byteLength(entry.content, "utf8");
    } else if (entry.content instanceof Uint8Array) {
      byteSize += entry.content.byteLength;
    } else {
      throw pluginError("plugin_archive_invalid", `插件包条目内容非法：${path}`);
    }
    if (byteSize > maxBytes) {
      throw pluginError("plugin_archive_invalid", `插件包解压后超过大小上限：${maxBytes} 字节`);
    }
  }
  if (!seen.has(MANIFEST_PATH)) {
    throw pluginError("plugin_archive_invalid", `插件包缺少 ${MANIFEST_PATH} 清单`);
  }
}

export function createPluginInstaller(options: PluginInstallerOptions = {}): PluginInstaller {
  const records = new Map<string, InstalledPluginRecord>();
  const audit: PluginInstallAuditEntry[] = [];

  function nowIso(): string {
    const now = options.now;
    const value = typeof now === "function" ? now() : now ?? new Date();
    return value.toISOString();
  }

  function record(entry: Omit<PluginInstallAuditEntry, "at">): void {
    const item = { ...entry, at: nowIso() };
    audit.push(item);
    options.recordAudit?.(item);
  }

  function requireInstalled(pluginId: string): InstalledPluginRecord {
    const existing = records.get(pluginId);
    if (!existing || existing.status !== "installed") {
      throw pluginError("plugin_not_installed", `插件未安装：${pluginId}`);
    }
    return existing;
  }

  return {
    install(input: InstallPluginInput): InstalledPluginRecord {
      const pluginId = typeof input.pluginId === "string" ? input.pluginId.trim() : "";
      const version = typeof input.version === "string" ? input.version.trim() : "";
      if (pluginId.length === 0 || version.length === 0) {
        throw pluginError("plugin_package_invalid", "插件 ID 与版本不能为空");
      }
      if (!DIGEST_PATTERN.test(input.digest)) {
        throw pluginError("plugin_package_invalid", "插件 digest 必须是 sha256 摘要");
      }
      const archive = input.archive;
      if (archive === null || typeof archive !== "object" || !DIGEST_PATTERN.test(archive.digest)) {
        throw pluginError("plugin_archive_invalid", "插件包 digest 非法");
      }
      if (archive.digest !== input.digest) {
        throw pluginError("plugin_digest_mismatch", "插件包 digest 与安装 digest 不一致");
      }
      assertSafeArchiveEntries(archive.entries, options);

      const existing = records.get(pluginId);
      if (existing && existing.status === "installed" && existing.version === version && existing.digest === input.digest) {
        return existing;
      }
      const previous = existing && existing.status === "installed"
        ? { version: existing.version, digest: existing.digest }
        : existing?.previous;
      const installed: InstalledPluginRecord = {
        pluginId,
        version,
        digest: input.digest,
        status: "installed",
        installedAt: nowIso(),
        ...(previous ? { previous } : {}),
      };
      records.set(pluginId, installed);
      record({ action: "installed", pluginId, version });
      return installed;
    },

    uninstall(pluginId: string, input: { reason: string }): InstalledPluginRecord {
      const existing = requireInstalled(pluginId);
      const uninstalled: InstalledPluginRecord = {
        ...existing,
        status: "uninstalled",
        installedAt: nowIso(),
        ...(input.reason.trim().length > 0 ? { previous: existing.previous } : {}),
      };
      records.set(pluginId, uninstalled);
      record({ action: "uninstalled", pluginId, version: existing.version });
      return uninstalled;
    },

    rollback(pluginId: string, _input: { readonly reason?: string | undefined } = {}): InstalledPluginRecord {
      const existing = records.get(pluginId);
      if (!existing || existing.status !== "installed") {
        throw pluginError("plugin_rollback_unavailable", `插件不可回滚：${pluginId}`);
      }
      if (!existing.previous) {
        throw pluginError("plugin_rollback_unavailable", `插件没有可回滚的上一版本：${pluginId}`);
      }
      const rolledBack: InstalledPluginRecord = {
        pluginId,
        version: existing.previous.version,
        digest: existing.previous.digest,
        status: "installed",
        installedAt: nowIso(),
        previous: { version: existing.version, digest: existing.digest },
      };
      records.set(pluginId, rolledBack);
      record({ action: "rolled_back", pluginId, version: rolledBack.version });
      return rolledBack;
    },

    get(pluginId: string): InstalledPluginRecord | null {
      return records.get(pluginId) ?? null;
    },

    list(): readonly InstalledPluginRecord[] {
      return [...records.values()];
    },

    auditLog(): readonly PluginInstallAuditEntry[] {
      return [...audit];
    },

    startTaskSandbox(input: StartPluginSandboxInput): PluginTaskSandbox {
      const plugin = requireInstalled(input.pluginId);
      const taskId = typeof input.taskId === "string" ? input.taskId.trim() : "";
      if (taskId.length === 0) {
        throw pluginError("plugin_sandbox_task_required", "插件沙箱必须绑定任务");
      }

      // 只复制任务级显式变量：parentEnv 从不读取，避免父进程凭证泄漏。
      const env: Record<string, string> = {};
      for (const [key, value] of Object.entries(input.taskEnv ?? {})) {
        if (!ENV_KEY_PATTERN.test(key) || typeof value !== "string") {
          throw pluginError("plugin_sandbox_environment_forbidden", `插件沙箱环境变量非法：${key}`);
        }
        if (FORBIDDEN_ENV_KEY_PATTERN.test(key)) {
          throw pluginError("plugin_sandbox_environment_forbidden", `插件沙箱不允许注入敏感环境变量：${key}`);
        }
        env[key] = value;
      }

      const requestedHosts = input.requestedHosts ?? [];
      const allowedHosts = new Set(input.allowedHosts ?? []);
      for (const host of requestedHosts) {
        if (typeof host !== "string" || host.trim().length === 0 || !allowedHosts.has(host)) {
          throw pluginError("plugin_network_forbidden", `插件网络访问未获授权：${String(host)}`);
        }
      }

      const sandbox: PluginTaskSandbox = {
        pluginId: plugin.pluginId,
        taskId,
        env: Object.freeze(env),
        network: {
          mode: requestedHosts.length === 0 ? "none" : "allowlisted",
          hosts: Object.freeze([...requestedHosts]),
        },
        startedAt: nowIso(),
      };
      record({ action: "sandbox_started", pluginId: plugin.pluginId, version: plugin.version });
      return sandbox;
    },
  };
}

export function pluginArchiveDigest(entries: readonly PluginArchiveEntry[]): string {
  const digest = createHash("sha256");
  for (const entry of [...entries].sort((left, right) => left.path.localeCompare(right.path))) {
    digest.update(`${entry.path}\0`);
    digest.update(typeof entry.content === "string" ? Buffer.from(entry.content, "utf8") : entry.content);
    digest.update("\0");
  }
  return `sha256:${digest.digest("hex")}`;
}
