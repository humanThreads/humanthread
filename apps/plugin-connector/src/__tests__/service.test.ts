import { describe, expect, it, vi } from "vitest";

import { ConnectorError } from "../contract";
import { type QueryExecutor } from "../connectors/database";
import { buildMinimalPdf } from "./pdf-fixture";
import {
  callConnector,
  connectorErrorResponse,
  connectorServiceRequestSchema,
  createRegistry,
} from "../service";

const execute: QueryExecutor = vi.fn(async () => ({ columns: ["id"], rows: [[1]], rowCount: 1 })) as unknown as QueryExecutor;

function registry() {
  return createRegistry({ database: { executor: execute } });
}

describe("适配服务入口", () => {
  it("注册了四个场景连接器（数据库需要部署策略配置）", () => {
    const withDatabase = registry();
    expect(withDatabase.connectors.map((connector) => connector.id)).toEqual(["gitlab", "feishu", "document", "database"]);
    // 未配置数据源时不注册 database：宁可 404，也不给一个连不上库的空壳。
    const withoutDatabase = createRegistry({});
    expect(withoutDatabase.connectors.map((connector) => connector.id)).toEqual(["gitlab", "feishu", "document"]);
  });

  it("按 nodeType 路由到正确的连接器并返回执行事实", async () => {
    const result = await callConnector({
      registry: registry(),
      nodeType: "io.humanthread.database.query.select@1",
      payload: { sql: "select id from tasks" },
      headers: {},
    });
    expect(result.connectorId).toBe("database");
    expect(result.nodeType).toBe("io.humanthread.database.query.select@1");
    expect(result.output).toEqual({ columns: ["id"], rows: [[1]], rowCount: 1, truncated: false });
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("远程连接器缺凭据头时返回 401，不把请求发出去", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    await expect(callConnector({
      registry: registry(),
      nodeType: "io.humanthread.gitlab.project.list@1",
      payload: { search: "x" },
      headers: {},
      fetchImpl,
    })).rejects.toMatchObject({ code: "connector_credential_missing" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("本地连接器（文档/数据库）不需要凭据头", async () => {
    const result = await callConnector({
      registry: registry(),
      nodeType: "io.humanthread.document.pdf.extract@1",
      payload: { contentBase64: buildMinimalPdf("Hello") },
      headers: {},
    });
    expect(result.connectorId).toBe("document");
    expect(result.output).toMatchObject({ pageCount: 1 });
  });

  it("未注册的 nodeType 返回 404 语义，绝不落到默认连接器", async () => {
    await expect(callConnector({
      registry: registry(),
      nodeType: "io.humanthread.jira.issue.create@1",
      payload: {},
      headers: {},
    })).rejects.toMatchObject({ code: "connector_node_unknown" });
  });

  it("错误响应映射为稳定状态码，且不泄漏堆栈", () => {
    expect(connectorErrorResponse(new ConnectorError("connector_node_unknown", "x"))).toEqual({
      status: 404,
      body: { code: "connector_node_unknown", message: "x" },
    });
    expect(connectorErrorResponse(new ConnectorError("connector_input_invalid", "bad input")).status).toBe(400);
    expect(connectorErrorResponse(new ConnectorError("connector_credential_missing", "no credential")).status).toBe(401);
    expect(connectorErrorResponse(new ConnectorError("connector_timeout", "timeout")).status).toBe(504);
    expect(connectorErrorResponse(new ConnectorError("connector_upstream_error", "bad gateway", 500))).toEqual({
      status: 502,
      body: { code: "connector_upstream_error", message: "bad gateway", upstreamStatus: 500 },
    });
    const unexpected = connectorErrorResponse(new Error("ECONNREFUSED 192.0.2.10:3306"));
    expect(unexpected).toEqual({
      status: 500,
      body: { code: "connector_internal_error", message: "connector failed unexpectedly" },
    });
    expect(JSON.stringify(unexpected)).not.toContain("192.0.2.10");
  });

  it("请求体 schema 拒绝额外字段（防止自带数据源或凭据）", () => {
    expect(connectorServiceRequestSchema.safeParse({
      nodeType: "io.humanthread.database.query.select@1",
      input: { sql: "select 1" },
      datasource: "mysql://root@host",
    }).success).toBe(false);
  });
});
