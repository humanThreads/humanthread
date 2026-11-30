import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const dir = join(process.cwd(), "docs/operations/deprecation");
const backlog = readFileSync(join(dir, "deprecation-backlog.md"), "utf8");
const readme = readFileSync(join(dir, "README.md"), "utf8");
const schema = readFileSync(join(process.cwd(), "prisma/schema.prisma"), "utf8");

test("待废弃目录只登记不执行，且明确说明登记不等于删除", () => {
  assert.match(readme, /登记不等于授权删除/u);
  assert.match(backlog, /不代表已经删除/u);
  assert.match(backlog, /未执行任何删除/u);
  assert.deepEqual(
    readdirSync(dir).filter((name) => name.endsWith(".md")).sort(),
    ["README.md", "deprecation-backlog.md"],
  );
});

test("清单里的每个待废弃对象在 schema 中仍存在，说明确实没有提前删掉", () => {
  for (const model of [
    "WorkflowDefinitionVersion",
    "AgentSession",
    "ProjectAssetReference",
    "RecoveryDecision",
    "CompanyPluginPolicy",
  ]) {
    assert.ok(new RegExp(`^model ${model} \\{`, "mu").test(schema), `${model} 仍在 schema 中登记为待废弃`);
  }
  for (const field of ["orchestrationPolicyId", "capabilityRequirements", "currentLoopRunId", "accountableUserId", "providerConfig"]) {
    assert.ok(schema.includes(field), `${field} 仍在 schema 中登记为待废弃`);
  }
  // Team 只登记待评估，Project.teamId 仍是必填外键，不能提前动。
  assert.ok(/^model Team \{/mu.test(schema), "Team 仍存在");
  assert.match(schema, /teamId\s+String\s+@db\.VarChar\(64\)/u, "Project.teamId 仍为必填");
});

test("清单要求删除前逐条复查数据与依赖，不允许直接照单执行", () => {
  assert.match(backlog, /删除前必须逐条复查/u);
  assert.match(backlog, /数据先查再删/u);
  assert.match(backlog, /一次一批/u);
  assert.match(backlog, /审计\/追溯类字段默认保留|默认不删/u);
});

test("Team 维度只登记待评估，并记录它不属于公司层级", () => {
  assert.match(backlog, /## 第四批：`Team` 组织维度（待评估，未执行）/u);
  assert.match(backlog, /没有 `companyId`，也没有 `spaceId`/u);
  assert.match(backlog, /与「智能团队」无关/u);
  assert.match(backlog, /风险显著高于前几批/u);
});

test("清单记录核查基线与可复现方法，避免结论脱离版本", () => {
  assert.match(backlog, /d63b7284/u);
  assert.match(backlog, /Prisma 关系字段/u);
  assert.match(backlog, /2712/u);
});
