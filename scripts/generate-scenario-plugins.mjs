import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "examples/plugins/scenarios");

const LICENSE = `Copyright 2026 HumanThread

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
`;

const sha = (text) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

const SCENARIOS = [
  {
    dir: "gitlab",
    packageId: "io.humanthread.gitlab",
    displayName: "GitLab 研发协作",
    description: "查询项目与分支、读取 CI 流水线状态，并在显式确认后触发流水线。凭据为 GitLab 访问令牌，端点由公司策略下发。",
    scopes: [{ name: "GITLAB_TOKEN", purpose: "git" }],
    // remote_connector 必须声明网络权限；带凭据的还要声明 credential.use。
    permissions: ["network.allowlisted", "credential.use"],
    nodes: [
      {
        nodeType: "io.humanthread.gitlab.project.list@1",
        displayName: "查询项目",
        description: "按关键字搜索可访问的 GitLab 项目，返回路径与默认分支。",
        input: { type: "object", properties: { search: { type: "string", minLength: 1, maxLength: 200 }, limit: { type: "integer", minimum: 1, maximum: 100 } }, additionalProperties: false },
        output: { type: "object", required: ["projects"], properties: { projects: { type: "array", items: { type: "object", required: ["id", "pathWithNamespace", "defaultBranch"], properties: { id: { type: "integer" }, pathWithNamespace: { type: "string" }, defaultBranch: { type: ["string", "null"] } }, additionalProperties: false } } }, additionalProperties: false },
        timeoutMs: 20000,
      },
      {
        nodeType: "io.humanthread.gitlab.branch.list@1",
        displayName: "查询分支",
        description: "列出指定项目的分支与最新提交，用于确认分支是否已推送。",
        input: { type: "object", required: ["project"], properties: { project: { type: "string", minLength: 3, maxLength: 300 }, limit: { type: "integer", minimum: 1, maximum: 100 } }, additionalProperties: false },
        output: { type: "object", required: ["branches"], properties: { branches: { type: "array", items: { type: "object", required: ["name", "commitSha", "committedAt", "protected"], properties: { name: { type: "string" }, commitSha: { type: "string" }, committedAt: { type: ["string", "null"] }, protected: { type: "boolean" } }, additionalProperties: false } } }, additionalProperties: false },
        timeoutMs: 20000,
      },
      {
        nodeType: "io.humanthread.gitlab.pipeline.status@1",
        displayName: "查询流水线状态",
        description: "读取项目最近若干条流水线的状态、引用、SHA 与页面地址，不返回构建日志。",
        input: { type: "object", required: ["projectId"], properties: { projectId: { type: "integer", minimum: 1 }, ref: { type: "string", minLength: 1, maxLength: 200 }, limit: { type: "integer", minimum: 1, maximum: 50 } }, additionalProperties: false },
        output: { type: "object", required: ["pipelines"], properties: { pipelines: { type: "array", items: { type: "object", required: ["id", "status", "ref", "sha", "webUrl", "createdAt", "updatedAt"], properties: { id: { type: "integer" }, status: { type: "string" }, ref: { type: "string" }, sha: { type: "string" }, webUrl: { type: "string" }, createdAt: { type: ["string", "null"] }, updatedAt: { type: ["string", "null"] } }, additionalProperties: false } } }, additionalProperties: false },
        timeoutMs: 20000,
      },
      {
        nodeType: "io.humanthread.gitlab.pipeline.trigger@1",
        displayName: "触发流水线",
        description: "对指定引用触发一条流水线。这是唯一的写操作，必须显式传 confirm=true。",
        input: { type: "object", required: ["projectId", "ref", "confirm"], properties: { projectId: { type: "integer", minimum: 1 }, ref: { type: "string", minLength: 1, maxLength: 200 }, confirm: { const: true } }, additionalProperties: false },
        output: { type: "object", required: ["pipeline"], properties: { pipeline: { type: "object", required: ["id", "status", "ref", "sha"], properties: { id: { type: "integer" }, status: { type: "string" }, ref: { type: "string" }, sha: { type: "string" } }, additionalProperties: false } }, additionalProperties: false },
        timeoutMs: 30000,
      },
    ],
  },
  {
    dir: "feishu",
    packageId: "io.humanthread.feishu",
    displayName: "飞书协作沟通",
    description: "发送文本消息、查询日历日程、读取审批实例状态。凭据为飞书自建应用的 appId:appSecret，端点由公司策略下发。",
    scopes: [{ name: "FEISHU_APP_CREDENTIAL", purpose: "other" }],
    permissions: ["network.allowlisted", "credential.use"],
    nodes: [
      {
        nodeType: "io.humanthread.feishu.message.send@1",
        displayName: "发送消息",
        description: "向指定会话或用户发送一条文本消息。",
        input: { type: "object", required: ["receiveId", "receiveIdType", "text"], properties: { receiveId: { type: "string", minLength: 1, maxLength: 200 }, receiveIdType: { enum: ["chat_id", "open_id", "user_id", "union_id", "email"] }, text: { type: "string", minLength: 1, maxLength: 4000 } }, additionalProperties: false },
        output: { type: "object", required: ["messageId", "chatId"], properties: { messageId: { type: "string" }, chatId: { type: ["string", "null"] } }, additionalProperties: false },
        timeoutMs: 20000,
      },
      {
        nodeType: "io.humanthread.feishu.calendar.events@1",
        displayName: "查询日程",
        description: "按秒级时间戳窗口读取某日历的事件，返回时间、状态与重复规则。",
        input: { type: "object", required: ["calendarId", "startTimestamp", "endTimestamp"], properties: { calendarId: { type: "string", minLength: 1, maxLength: 200 }, startTimestamp: { type: "string", pattern: "^\\d{1,12}$" }, endTimestamp: { type: "string", pattern: "^\\d{1,12}$" }, pageSize: { type: "integer", minimum: 1, maximum: 100 } }, additionalProperties: false },
        output: { type: "object", required: ["events"], properties: { events: { type: "array", items: { type: "object", required: ["eventId", "summary", "startAt", "endAt", "timezone", "status", "recurrence"], properties: { eventId: { type: "string" }, summary: { type: "string" }, startAt: { type: ["string", "null"] }, endAt: { type: ["string", "null"] }, timezone: { type: ["string", "null"] }, status: { type: "string" }, recurrence: { type: ["string", "null"] } }, additionalProperties: false } } }, additionalProperties: false },
        timeoutMs: 20000,
      },
      {
        nodeType: "io.humanthread.feishu.approval.status@1",
        displayName: "查询审批状态",
        description: "读取审批实例的整体状态与各节点状态。刻意不返回表单内容与审批意见。",
        input: { type: "object", required: ["instanceCode"], properties: { instanceCode: { type: "string", minLength: 1, maxLength: 200 } }, additionalProperties: false },
        output: { type: "object", required: ["instanceCode", "approvalCode", "status", "startedAt", "endedAt", "nodeStatuses"], properties: { instanceCode: { type: "string" }, approvalCode: { type: "string" }, status: { type: "string" }, startedAt: { type: ["string", "null"] }, endedAt: { type: ["string", "null"] }, nodeStatuses: { type: "array", items: { type: "object", required: ["type", "status"], properties: { type: { type: "string" }, status: { type: "string" } }, additionalProperties: false } } }, additionalProperties: false },
        timeoutMs: 20000,
      },
    ],
  },
  {
    dir: "document",
    packageId: "io.humanthread.document",
    displayName: "文档处理",
    description: "解析 PDF 文本、调用 OCR 执行器识别图片、生成 Word 与 Excel 文件。全部在进程内完成，文档内容不出网。",
    scopes: [],
    permissions: ["network.allowlisted"],
    nodes: [
      {
        nodeType: "io.humanthread.document.pdf.extract@1",
        displayName: "解析 PDF",
        description: "逐页提取 PDF 文本，返回页数与截断标记，不返回原始字节。",
        input: { type: "object", required: ["contentBase64"], properties: { contentBase64: { type: "string", minLength: 1, maxLength: 41943040 }, maxPages: { type: "integer", minimum: 1, maximum: 500 } }, additionalProperties: false },
        output: { type: "object", required: ["pageCount", "extractedPages", "truncated", "pages"], properties: { pageCount: { type: "integer" }, extractedPages: { type: "integer" }, truncated: { type: "boolean" }, pages: { type: "array", items: { type: "object", required: ["pageNumber", "text"], properties: { pageNumber: { type: "integer" }, text: { type: "string" } }, additionalProperties: false } } }, additionalProperties: false },
        timeoutMs: 45000,
      },
      {
        nodeType: "io.humanthread.document.ocr.image@1",
        displayName: "OCR 识别",
        description: "调用部署侧注入的 OCR 执行器识别图片文本。未配置执行器时明确返回 executor_not_configured。",
        input: { type: "object", required: ["contentBase64"], properties: { contentBase64: { type: "string", minLength: 1, maxLength: 20971520 }, language: { type: "string", minLength: 2, maxLength: 32 } }, additionalProperties: false },
        output: { type: "object", required: ["status"], properties: { status: { enum: ["completed", "executor_not_configured"] }, reason: { type: "string" }, text: { type: "string" }, confidence: { type: "number" }, language: { type: "string" } }, additionalProperties: false },
        timeoutMs: 45000,
      },
      {
        nodeType: "io.humanthread.document.docx.generate@1",
        displayName: "生成 Word",
        description: "按标题与分段生成 docx，返回 base64 内容与字节长度。",
        input: { type: "object", required: ["title", "sections"], properties: { title: { type: "string", minLength: 1, maxLength: 200 }, sections: { type: "array", minItems: 1, maxItems: 200, items: { type: "object", properties: { heading: { type: "string", maxLength: 200 }, paragraphs: { type: "array", maxItems: 5000, items: { type: "string", maxLength: 20000 } } }, additionalProperties: false } } }, additionalProperties: false },
        output: { type: "object", required: ["contentBase64", "mimeType", "byteLength"], properties: { contentBase64: { type: "string" }, mimeType: { type: "string" }, byteLength: { type: "integer" } }, additionalProperties: false },
        timeoutMs: 30000,
      },
      {
        nodeType: "io.humanthread.document.xlsx.generate@1",
        displayName: "生成 Excel",
        description: "按列定义与数据行生成 xlsx，只写入声明过的列。",
        input: { type: "object", required: ["sheetName", "columns", "rows"], properties: { sheetName: { type: "string", minLength: 1, maxLength: 31 }, columns: { type: "array", minItems: 1, maxItems: 100, items: { type: "object", required: ["key", "title"], properties: { key: { type: "string", minLength: 1, maxLength: 64 }, title: { type: "string", minLength: 1, maxLength: 200 } }, additionalProperties: false } }, rows: { type: "array", maxItems: 5000, items: { type: "object" } } }, additionalProperties: false },
        output: { type: "object", required: ["contentBase64", "mimeType", "sheetName", "rowCount", "byteLength"], properties: { contentBase64: { type: "string" }, mimeType: { type: "string" }, sheetName: { type: "string" }, rowCount: { type: "integer" }, byteLength: { type: "integer" } }, additionalProperties: false },
        timeoutMs: 30000,
      },
    ],
  },
  {
    dir: "database",
    packageId: "io.humanthread.database",
    displayName: "数据查询与报表",
    description: "对 MySQL/PostgreSQL 执行单条只读查询并导出 Excel 报表。连接串与账号由部署策略持有，插件只能提交 SQL 与参数。",
    scopes: [],
    permissions: ["network.allowlisted"],
    nodes: [
      {
        nodeType: "io.humanthread.database.query.select@1",
        displayName: "只读查询",
        description: "执行一条 SELECT / WITH 查询，超过行数上限时截断并标记 truncated。",
        input: { type: "object", required: ["sql"], properties: { sql: { type: "string", minLength: 1, maxLength: 20000 }, parameters: { type: "array", maxItems: 200, items: { type: ["string", "number", "boolean", "null"] } }, maxRows: { type: "integer", minimum: 1, maximum: 50000 } }, additionalProperties: false },
        output: { type: "object", required: ["columns", "rows", "rowCount", "truncated"], properties: { columns: { type: "array", items: { type: "string" } }, rows: { type: "array", items: { type: "array" } }, rowCount: { type: "integer" }, truncated: { type: "boolean" } }, additionalProperties: false },
        timeoutMs: 45000,
      },
      {
        nodeType: "io.humanthread.database.report.export@1",
        displayName: "导出报表",
        description: "执行一条只读查询并把结果导出为 xlsx，回传实际执行的 SQL 以便审计。",
        input: { type: "object", required: ["sql", "sheetName"], properties: { sql: { type: "string", minLength: 1, maxLength: 20000 }, parameters: { type: "array", maxItems: 200, items: { type: ["string", "number", "boolean", "null"] } }, sheetName: { type: "string", minLength: 1, maxLength: 31 }, title: { type: "string", minLength: 1, maxLength: 200 }, maxRows: { type: "integer", minimum: 1, maximum: 50000 } }, additionalProperties: false },
        output: { type: "object", required: ["contentBase64", "mimeType", "sheetName", "rowCount", "truncated", "sql", "byteLength"], properties: { contentBase64: { type: "string" }, mimeType: { type: "string" }, sheetName: { type: "string" }, rowCount: { type: "integer" }, truncated: { type: "boolean" }, sql: { type: "string" }, byteLength: { type: "integer" } }, additionalProperties: false },
        timeoutMs: 60000,
      },
    ],
  },
];

const configSchema = { type: "object", properties: {}, additionalProperties: false };
const uiSchema = { type: "object", properties: {} };

for (const scenario of SCENARIOS) {
  const root = join(ROOT, scenario.dir);
  await mkdir(join(root, "schemas"), { recursive: true });
  await mkdir(join(root, "dist"), { recursive: true });
  await writeFile(join(root, "LICENSE"), LICENSE);
  // remote_connector 不执行本地代码：入口文件只是协议占位，说明真实执行在适配服务侧。
  await writeFile(join(root, "dist/index.js"), `// remote_connector: 调用由 HumanThread 适配服务执行，本文件不承载业务逻辑。\nexport {};\n`);

  const nodes = [];
  for (const [index, node] of scenario.nodes.entries()) {
    const base = scenario.nodes[index].nodeType.replace(/^io\.humanthread\./, "").replace(/@\d+$/u, "").replace(/\./gu, "-");
    const inputPath = `schemas/${base}.input.json`;
    const outputPath = `schemas/${base}.output.json`;
    const configPath = `schemas/${base}.config.json`;
    const uiPath = `schemas/${base}.ui.json`;
    const files = [
      [inputPath, { $schema: "https://json-schema.org/draft/2020-12/schema", ...node.input }],
      [outputPath, { $schema: "https://json-schema.org/draft/2020-12/schema", ...node.output }],
      [configPath, { $schema: "https://json-schema.org/draft/2020-12/schema", ...configSchema }],
      [uiPath, uiSchema],
    ];
    for (const [path, value] of files) await writeFile(join(root, path), json(value));
    const ref = async (path) => ({ path, dialect: "2020-12", digest: sha(await readFile(join(root, path), "utf8")) });

    nodes.push({
      nodeType: node.nodeType,
      displayName: node.displayName,
      description: node.description,
      executionTarget: "platform",
      inputSchema: await ref(inputPath),
      outputSchema: await ref(outputPath),
      configSchema: await ref(configPath),
      uiSchema: await ref(uiPath),
      permissions: [...scenario.permissions].sort(),
      ...(scenario.scopes.length > 0 ? { credentialScopes: scenario.scopes } : {}),
      resourceRequirements: { network: "allowlisted", timeoutMs: node.timeoutMs },
      retryPolicy: { maxAttempts: 1, backoff: "none", idempotency: "safe" },
      costPolicy: { meter: "none" },
    });
  }

  const manifest = {
    schemaVersion: 1,
    packageId: scenario.packageId,
    version: "0.1.0",
    displayName: scenario.displayName,
    description: scenario.description,
    license: { spdx: "Apache-2.0", redistributable: true, licenseFile: "LICENSE" },
    publisher: { id: "humanthread", displayName: "HumanThread" },
    compatibleHumanThreadVersions: { min: "0.1.7" },
    runtime: { kind: "remote_connector", protocolVersion: 1, entry: "dist/index.js" },
    nodes,
    ...(scenario.scopes.length > 0 ? { credentialScopes: scenario.scopes } : {}),
    integrity: { digest: `sha256:${"0".repeat(64)}` },
  };
  await writeFile(join(root, "humanthread-plugin.json"), json(manifest));
  console.log("generated", scenario.dir, nodes.length, "nodes");
}
