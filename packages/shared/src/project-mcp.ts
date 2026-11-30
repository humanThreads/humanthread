import { createHash } from "node:crypto";

import { z } from "zod";

/**
 * The leased checklist MCP server is written by the Worker itself. A project
 * server with this name would silently produce a duplicate TOML table, so the
 * name is reserved instead of merged.
 */
export const MCP_CHECKLIST_RESERVED_SERVER_NAME = "humanthread_checklist";

const projectMcpServerNameSchema = z.string().trim().min(1).max(191)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u, "MCP server 名只能包含字母、数字、点、下划线和连字符");
const projectMcpSecretNameSchema = z.string().trim().min(1).max(191)
  .regex(/^HT_MCP_[A-Z0-9_]{1,180}$/u, "MCP 凭证名必须使用 HT_MCP_ 前缀的大写环境变量名");
const projectMcpHeaderNameSchema = z.string().trim().min(1).max(128)
  .regex(/^[A-Za-z0-9-]+$/u, "MCP header 名无效");
const projectMcpTimeoutSchema = (max: number, fallback: number) => z.number().int().min(1).max(max).default(fallback);
const projectMcpToolNamesSchema = z.array(z.string().trim().min(1).max(191)).max(64);

/**
 * URL validation is syntactic only. The platform never dials an MCP endpoint:
 * Codex inside the Worker owns that connection, and the Worker already has
 * internal-network access and runs arbitrary repository code. A platform-side
 * host allowlist would add deployment friction without adding protection.
 */
export function normalizeProjectMcpUrl(value: string, field = "MCP 地址"): string {
  const raw = value.trim();
  if (!raw || raw.length > 1024 || /[\u0000-\u001f\u007f\s]/u.test(raw)) throw new Error(`${field}无效`);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${field}无效`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error(`${field}必须使用 http 或 https`);
  if (parsed.username || parsed.password) throw new Error(`${field}不允许包含 userinfo`);
  if (parsed.hash) throw new Error(`${field}不允许包含 fragment`);
  return parsed.toString();
}

// A stdio command is executed directly (never through a shell), so accepting
// shell metacharacters would let a saved configuration degrade into arbitrary
// shell execution and confuse operators about what actually runs.
const SHELL_METACHARACTERS = /[\u0000-\u001f\u007f\s;&|<>`$(){}*?!~\\'"]/u;

export function normalizeProjectMcpCommand(value: string): string {
  const command = value.trim();
  if (!command || command.length > 512) throw new Error("MCP command 无效");
  if (SHELL_METACHARACTERS.test(command)) throw new Error("MCP command 必须是可执行文件名或绝对路径，不含空格与 shell 元字符");
  if (command.includes("/") && !command.startsWith("/")) throw new Error("MCP command 必须是可执行文件名或绝对路径");
  return command;
}

const projectMcpTelemetrySchema = {
  startupTimeoutSec: projectMcpTimeoutSchema(120, 30),
  toolTimeoutSec: projectMcpTimeoutSchema(3_600, 300),
  enabledTools: projectMcpToolNamesSchema.default([]),
  disabledTools: projectMcpToolNamesSchema.default([]),
};

const projectMcpRemoteServerInputSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{32}$/u).optional(),
  name: projectMcpServerNameSchema,
  enabled: z.boolean().default(true),
  transport: z.literal("streamable_http"),
  url: z.string().trim().min(1).max(1024),
  authMode: z.enum(["none", "bearer", "header"]).default("none"),
  bearerTokenRef: projectMcpSecretNameSchema.optional(),
  headers: z.array(z.object({
    name: projectMcpHeaderNameSchema,
    secretRef: projectMcpSecretNameSchema,
  }).strict()).max(8).default([]),
  ...projectMcpTelemetrySchema,
}).strict();

const projectMcpStdioServerInputSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{32}$/u).optional(),
  name: projectMcpServerNameSchema,
  enabled: z.boolean().default(true),
  transport: z.literal("stdio"),
  command: z.string().trim().min(1).max(512),
  args: z.array(z.string().max(1024)).max(32).default([]),
  envRefs: z.array(projectMcpSecretNameSchema).max(16).default([]),
  ...projectMcpTelemetrySchema,
}).strict();

const projectMcpServerInputSchema = z.discriminatedUnion("transport", [
  projectMcpRemoteServerInputSchema,
  projectMcpStdioServerInputSchema,
], { error: "MCP transport 取值不支持" });

const normalizedServerFields = {
  id: z.string().regex(/^[a-f0-9]{32}$/u, "MCP server 标识必须是 32 位小写 MD5"),
  startupTimeoutSec: projectMcpTimeoutSchema(120, 30),
  toolTimeoutSec: projectMcpTimeoutSchema(3_600, 300),
  enabledTools: projectMcpToolNamesSchema,
  disabledTools: projectMcpToolNamesSchema,
};

export const projectMcpRemoteServerSchema = projectMcpRemoteServerInputSchema.extend(normalizedServerFields);
export const projectMcpStdioServerSchema = projectMcpStdioServerInputSchema.extend(normalizedServerFields);
export const projectMcpServerSchema = z.discriminatedUnion("transport", [
  projectMcpRemoteServerSchema,
  projectMcpStdioServerSchema,
], { error: "MCP transport 取值不支持" });

export const projectMcpConfigurationInputSchema = z.object({
  schemaVersion: z.literal(1),
  servers: z.array(projectMcpServerInputSchema).max(20),
}).strict();

export const projectMcpConfigurationSchema = z.object({
  schemaVersion: z.literal(1),
  servers: z.array(projectMcpServerSchema).max(20),
}).strict();

const projectMcpRuntimeTelemetrySchema = {
  startupTimeoutSec: z.number().int().min(1).max(120),
  toolTimeoutSec: z.number().int().min(1).max(3_600),
  enabledTools: z.array(z.string().trim().min(1).max(191)).max(64),
  disabledTools: z.array(z.string().trim().min(1).max(191)).max(64),
};

/**
 * What the Worker actually receives. Only Secret *names* travel here; the
 * values arrive separately through the execution credential environment, so a
 * claim response can never be replayed into a disk-dumped config.
 */
export const projectMcpRuntimeServerSchema = z.discriminatedUnion("transport", [
  z.object({
    id: z.string().regex(/^[a-f0-9]{32}$/u),
    name: projectMcpServerNameSchema,
    transport: z.literal("streamable_http"),
    url: z.string().min(1).max(1024),
    authMode: z.enum(["none", "bearer", "header"]),
    bearerTokenEnvVar: projectMcpSecretNameSchema.optional(),
    headerEnvVars: z.record(projectMcpHeaderNameSchema, projectMcpSecretNameSchema),
    ...projectMcpRuntimeTelemetrySchema,
  }).strict(),
  z.object({
    id: z.string().regex(/^[a-f0-9]{32}$/u),
    name: projectMcpServerNameSchema,
    transport: z.literal("stdio"),
    command: z.string().min(1).max(512),
    args: z.array(z.string().max(1024)).max(32),
    envRefs: z.array(projectMcpSecretNameSchema).max(16),
    ...projectMcpRuntimeTelemetrySchema,
  }).strict(),
], { error: "MCP transport 取值不支持" });

export type ProjectMcpServer = z.infer<typeof projectMcpServerSchema>;
export type ProjectMcpConfiguration = z.infer<typeof projectMcpConfigurationSchema>;
export type ProjectMcpRuntimeServer = z.infer<typeof projectMcpRuntimeServerSchema>;

export function projectMcpServerId(name: string): string {
  return createHash("md5").update(["project-mcp-server", name.trim().toLowerCase()].join("\u0000")).digest("hex");
}

function assertServerAuthShape(server: ProjectMcpServer): void {
  if (server.transport !== "streamable_http") return;
  if (server.authMode === "bearer" && !server.bearerTokenRef) {
    throw new Error(`MCP server ${server.name} 选择 bearer 鉴权时必须指定凭证`);
  }
  if (server.authMode === "none" && server.bearerTokenRef) {
    throw new Error(`MCP server ${server.name} 未启用 bearer 鉴权，不应指定 bearer 凭证`);
  }
  const headerNames = server.headers.map((header) => header.name.toLowerCase());
  if (new Set(headerNames).size !== headerNames.length) {
    throw new Error(`MCP server ${server.name} 的 header 名重复`);
  }
}

/**
 * Derives the stored shape: ids, defaults and validation. Duplicate names are
 * rejected case-insensitively because the Codex TOML section name is derived
 * from the server name.
 */
export function normalizeProjectMcpConfiguration(value: unknown): ProjectMcpConfiguration {
  const parsed = projectMcpConfigurationInputSchema.parse(value);
  const seen = new Set<string>();
  const servers = parsed.servers.map((server) => {
    const normalizedName = server.name.trim();
    const key = normalizedName.toLowerCase();
    if (key === MCP_CHECKLIST_RESERVED_SERVER_NAME) {
      throw new Error(`MCP server 名 ${MCP_CHECKLIST_RESERVED_SERVER_NAME} 是平台保留名`);
    }
    if (seen.has(key)) throw new Error(`MCP server 名 ${normalizedName} 重复`);
    seen.add(key);
    const derivedId = projectMcpServerId(normalizedName);
    const normalized: ProjectMcpServer = server.transport === "streamable_http"
      ? {
          ...server,
          name: normalizedName,
          url: normalizeProjectMcpUrl(server.url),
          id: derivedId,
        }
      : {
          ...server,
          name: normalizedName,
          command: normalizeProjectMcpCommand(server.command),
          envRefs: [...new Set(server.envRefs)],
          id: derivedId,
        };
    assertServerAuthShape(normalized);
    return projectMcpServerSchema.parse(normalized);
  });
  return projectMcpConfigurationSchema.parse({ schemaVersion: parsed.schemaVersion, servers });
}

/**
 * A stored configuration that cannot be parsed must not block the Worker: the
 * caller decides how to fail, and `null`/`undefined` means "no MCP configured".
 */
export function projectMcpConfigurationAllowsRun(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  return projectMcpConfigurationSchema.safeParse(value).success;
}

export function projectMcpSecretNames(configuration: ProjectMcpConfiguration): string[] {
  const names = new Set<string>();
  for (const server of configuration.servers) {
    if (!server.enabled) continue;
    if (server.transport === "streamable_http") {
      if (server.bearerTokenRef) names.add(server.bearerTokenRef);
      for (const header of server.headers) names.add(header.secretRef);
    } else {
      for (const name of server.envRefs) names.add(name);
    }
  }
  return [...names].sort();
}

/**
 * Projects stored configuration into the Worker payload. Disabled servers and
 * every Secret value are dropped here; the caller resolves and verifies the
 * referenced Secret names before handing the payload to the Worker.
 */
export function projectMcpRuntimeServers(configuration: ProjectMcpConfiguration): ProjectMcpRuntimeServer[] {
  return configuration.servers
    .filter((server) => server.enabled)
    .map((server) => server.transport === "streamable_http"
      ? projectMcpRuntimeServerSchema.parse({
          id: server.id,
          name: server.name,
          transport: "streamable_http" as const,
          url: server.url,
          authMode: server.authMode,
          ...(server.bearerTokenRef ? { bearerTokenEnvVar: server.bearerTokenRef } : {}),
          headerEnvVars: Object.fromEntries(server.headers.map((header) => [header.name, header.secretRef])),
          startupTimeoutSec: server.startupTimeoutSec,
          toolTimeoutSec: server.toolTimeoutSec,
          enabledTools: server.enabledTools,
          disabledTools: server.disabledTools,
        })
      : projectMcpRuntimeServerSchema.parse({
          id: server.id,
          name: server.name,
          transport: "stdio" as const,
          command: server.command,
          args: server.args,
          envRefs: server.envRefs,
          startupTimeoutSec: server.startupTimeoutSec,
          toolTimeoutSec: server.toolTimeoutSec,
          enabledTools: server.enabledTools,
          disabledTools: server.disabledTools,
        }));
}
