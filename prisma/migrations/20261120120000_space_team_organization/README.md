# 空间组织架构：结构变更

## 范围

只做加法定变更，**不含任何 DROP / MODIFY / 数据删除**：

- 新建 `SpaceTeam`（多级树，`path` + `depth`）
- 新建 `SpaceTeamMembership`（人与智能员工多归属）
- `Project` 增可空 `spaceTeamId` 及索引、外键

## 为什么 `spaceTeamId` 先可空

已评审设计规定分两步：先建列并回填，确认无空值后再单独收紧为必填。
本次不收紧，避免数据未齐时阻塞发布。

## 数据回填

回填脚本见 `scripts/backfill-space-team-organization.mjs`，要求：

- 幂等：以 `(spaceId, parentId, name)` 与 `(teamId, subjectType, subjectKey)` 去重，可重跑
- 只做 INSERT/UPDATE，不删除任何既有行
- 不触碰遗留 `Team` 与 `Project.teamId`

## 执行顺序

1. 本迁移建表建列
2. 跑回填脚本
3. `prisma migrate diff` 复核结构，应只剩本次新增对象
4. 确认 `Project.spaceTeamId` 无空值后，再提交收紧必填的第二步迁移
