import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { QueryExecutor } from "../connectors/database";
import { createConnectorServer } from "../server";
import { createRegistry } from "../service";
import { buildMinimalPdf } from "./pdf-fixture";
import type { AddressInfo } from "node:net";

/**
 * 真实 HTTP 冒烟：起一个真实监听端口，用真实 fetch 调用。
 *
 * 覆盖单测覆盖不到的部分：路由、请求体解析、共享密钥、错误映射、
 * 以及「上游失败时插件拿到的是稳定错误码而不是 HTML 或堆栈」。
 */

const SECRET = "test-shared-secret";

function registry() {
  const executor: QueryExecutor = async (input) => {
    if (input.sql.includes("boom")) throw new Error("ECONNREFUSED 192.0.2.10:3306");
    return { columns: ["id", "title"], rows: [[1, "阶段3"]], rowCount: 1 };
  };
  return createRegistry({
    database: { executor },
    document: {},
    // GitLab 用冒牌上游，避免测试依赖内网服务的可用性。
    gitlab: { baseUrl: "https://gitlab.example.invalid" },
  });
}

let server: ReturnType<typeof createConnectorServer>;
let baseUrl: string;

beforeAll(async () => {
  server = createConnectorServer({ registry: registry(), sharedSecret: SECRET });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function invoke(body: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(`${baseUrl}/invoke`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-connector-secret": SECRET, ...headers },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

describe("适配服务 HTTP 冒烟", () => {
  it("只读查询走完整 HTTP 链路并返回执行事实", async () => {
    const result = await invoke({
      nodeType: "io.humanthread.database.query.select@1",
      input: { sql: "select id, title from tasks" },
    });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      connectorId: "database",
      nodeType: "io.humanthread.database.query.select@1",
      output: { columns: ["id", "title"], rows: [[1, "阶段3"]], rowCount: 1, truncated: false },
    });
  });

  it("PDF 解析走完整 HTTP 链路", async () => {
    const result = await invoke({
      nodeType: "io.humanthread.document.pdf.extract@1",
      input: { contentBase64: buildMinimalPdf("HTTP smoke") },
    });
    expect(result.status).toBe(200);
    expect(JSON.stringify(result.body)).toContain("HTTP smoke");
  });

  it("缺共享密钥返回 401，且不进入连接器", async () => {
    const response = await fetch(`${baseUrl}/invoke`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nodeType: "io.humanthread.document.ocr.image@1", input: { contentBase64: "eA==" } }),
    });
    expect(response.status).toBe(401);
  });

  it("未注册节点返回 404（不是 500）", async () => {
    const result = await invoke({ nodeType: "io.humanthread.jira.issue.create@1", input: {} });
    expect(result.status).toBe(404);
    expect(result.body).toMatchObject({ code: "connector_node_unknown" });
  });

  it("写语句返回 400，且带稳定原因", async () => {
    const result = await invoke({
      nodeType: "io.humanthread.database.query.select@1",
      input: { sql: "delete from tasks" },
    });
    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ code: "connector_input_invalid" });
  });

  it("未知执行异常不外泄内网地址与堆栈", async () => {
    const result = await invoke({
      nodeType: "io.humanthread.database.query.select@1",
      input: { sql: "select boom" },
    });
    expect(result.status).toBe(500);
    expect(result.body).toEqual({ code: "connector_internal_error", message: "connector failed unexpectedly" });
    expect(JSON.stringify(result.body)).not.toContain("192.0.2.10");
    expect(JSON.stringify(result.body)).not.toContain("ECONNREFUSED");
  });

  it("只服务 POST /invoke，其他路径与动词一律 404", async () => {
    const response = await fetch(`${baseUrl}/health`);
    expect(response.status).toBe(404);
    const getInvoke = await fetch(`${baseUrl}/invoke`, { headers: { "x-connector-secret": SECRET } });
    expect(getInvoke.status).toBe(404);
  });

  it("非 JSON 请求体返回 400 而不是抛异常", async () => {
    const response = await fetch(`${baseUrl}/invoke`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-connector-secret": SECRET },
      body: "{ not json",
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "connector_input_invalid" });
  });

  it("请求体带额外字段时拒绝（防止插件自带数据源）", async () => {
    const result = await invoke({
      nodeType: "io.humanthread.database.query.select@1",
      input: { sql: "select 1" },
      datasource: "mysql://reader@192.0.2.10/app",
    });
    expect(result.status).toBe(400);
  });
});
