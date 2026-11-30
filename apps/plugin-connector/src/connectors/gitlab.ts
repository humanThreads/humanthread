import { z } from "zod";

import {
  ConnectorError,
  findNode,
  type Connector,
  type ConnectorContext,
  type ConnectorNodeDefinition,
} from "../contract";
import { asNumber, asString, callUpstream } from "../http";

/**
 * GitLab 适配器：只读查询 + 显式确认的流水线触发。
 *
 * 权限边界：
 * - 查询类节点只需要 read_api
 * - 触发流水线是唯一写操作，必须带 `confirm: true`，且只能指定 ref
 *   （不让插件传任意变量，避免借触发流水线注入部署参数）
 */

export const GITLAB_DEFAULT_BASE_URL = "https://internal.example.com";

const PROJECT_LIST = "io.humanthread.gitlab.project.list@1";
const BRANCH_LIST = "io.humanthread.gitlab.branch.list@1";
const PIPELINE_STATUS = "io.humanthread.gitlab.pipeline.status@1";
const PIPELINE_TRIGGER = "io.humanthread.gitlab.pipeline.trigger@1";

export const GITLAB_NODES: ReadonlyArray<ConnectorNodeDefinition> = [
  { nodeType: PROJECT_LIST, upstreamHosts: ["internal.example.com"], timeoutMs: 20_000 },
  { nodeType: BRANCH_LIST, upstreamHosts: ["internal.example.com"], timeoutMs: 20_000 },
  { nodeType: PIPELINE_STATUS, upstreamHosts: ["internal.example.com"], timeoutMs: 20_000 },
  { nodeType: PIPELINE_TRIGGER, upstreamHosts: ["internal.example.com"], timeoutMs: 30_000 },
];

const projectListInput = z.object({
  search: z.string().trim().min(1).max(200).optional(),
  limit: z.number().int().min(1).max(100).optional(),
}).strict();

const branchListInput = z.object({
  project: z.string().trim().min(3).max(300),
  limit: z.number().int().min(1).max(100).optional(),
}).strict();

const pipelineStatusInput = z.object({
  projectId: z.number().int().positive(),
  ref: z.string().trim().min(1).max(200).optional(),
  limit: z.number().int().min(1).max(50).optional(),
}).strict();

const pipelineTriggerInput = z.object({
  projectId: z.number().int().positive(),
  ref: z.string().trim().min(1).max(200),
  /** 触发流水线会真的部署：必须由调用方显式确认。 */
  confirm: z.literal(true),
}).strict();

function parseInput<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new ConnectorError("connector_input_invalid", parsed.error.issues[0]?.message ?? "invalid input");
  }
  return parsed.data;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export interface GitLabConnector extends Connector {
  readonly id: "gitlab";
  readonly baseUrl: string;
}

export function createGitLabConnector(options: { baseUrl?: string } = {}): GitLabConnector {
  const baseUrl = (options.baseUrl ?? GITLAB_DEFAULT_BASE_URL).replace(/\/+$/u, "");

  const authHeaders = (context: ConnectorContext): Record<string, string> => ({
    authorization: `Bearer ${context.credential}`,
  });

  const api = (path: string): string => `${baseUrl}${path}`;

  return {
    id: "gitlab",
    baseUrl,
    nodes: GITLAB_NODES,
    async handle(nodeType, input, context) {
      // 未声明的节点必须先拒绝：适配服务不是通用代理。
      findNode(this, nodeType);
      switch (nodeType) {
        case PROJECT_LIST: {
          const parsed = parseInput(projectListInput, input);
          // 参数顺序固定：URL 是执行事实的一部分，便于日志与断言比对。
          const params = new URLSearchParams();
          if (parsed.search) params.set("search", parsed.search);
          params.set("per_page", String(parsed.limit ?? 20));
          params.set("order_by", "last_activity_at");
          params.set("simple", "true");
          const body = await callUpstream<unknown[]>(
            { method: "GET", url: api(`/api/v4/projects?${params.toString()}`), headers: authHeaders(context) },
            context,
          );
          return {
            projects: (Array.isArray(body) ? body : []).map((item) => {
              const row = record(item) ?? {};
              return {
                id: asNumber(row.id) ?? 0,
                pathWithNamespace: asString(row.path_with_namespace) ?? "",
                defaultBranch: asString(row.default_branch) ?? null,
              };
            }),
          };
        }
        case BRANCH_LIST: {
          const parsed = parseInput(branchListInput, input);
          // 项目路径必须整体编码成 %2F，否则会把仓库名当成子路径。
          const project = encodeURIComponent(parsed.project);
          const body = await callUpstream<unknown[]>(
            {
              method: "GET",
              url: api(`/api/v4/projects/${project}/repository/branches?per_page=${parsed.limit ?? 20}`),
              headers: authHeaders(context),
            },
            context,
          );
          return {
            branches: (Array.isArray(body) ? body : []).map((item) => {
              const row = record(item) ?? {};
              const commit = record(row.commit) ?? {};
              return {
                name: asString(row.name) ?? "",
                commitSha: asString(commit.id) ?? "",
                committedAt: asString(commit.committed_date) ?? null,
                protected: row.protected === true,
              };
            }),
          };
        }
        case PIPELINE_STATUS: {
          const parsed = parseInput(pipelineStatusInput, input);
          const params = new URLSearchParams();
          if (parsed.ref) params.set("ref", parsed.ref);
          params.set("per_page", String(parsed.limit ?? 5));
          const body = await callUpstream<unknown[]>(
            {
              method: "GET",
              url: api(`/api/v4/projects/${parsed.projectId}/pipelines?${params.toString()}`),
              headers: authHeaders(context),
            },
            context,
          );
          return {
            pipelines: (Array.isArray(body) ? body : []).map((item) => {
              const row = record(item) ?? {};
              return {
                id: asNumber(row.id) ?? 0,
                status: asString(row.status) ?? "unknown",
                ref: asString(row.ref) ?? "",
                sha: asString(row.sha) ?? "",
                webUrl: asString(row.web_url) ?? "",
                createdAt: asString(row.created_at) ?? null,
                updatedAt: asString(row.updated_at) ?? null,
              };
            }),
          };
        }
        case PIPELINE_TRIGGER: {
          const parsed = parseInput(pipelineTriggerInput, input);
          const body = record(await callUpstream<unknown>(
            {
              method: "POST",
              url: api(`/api/v4/projects/${parsed.projectId}/pipeline`),
              headers: authHeaders(context),
              body: { ref: parsed.ref },
            },
            context,
          )) ?? {};
          return {
            pipeline: {
              id: asNumber(body.id) ?? 0,
              status: asString(body.status) ?? "unknown",
              ref: asString(body.ref) ?? parsed.ref,
              sha: asString(body.sha) ?? "",
            },
          };
        }
        default:
          throw new ConnectorError("connector_node_unknown", "this connector does not provide the requested node type");
      }
    },
  };
}

export const gitlabConnector = createGitLabConnector();
