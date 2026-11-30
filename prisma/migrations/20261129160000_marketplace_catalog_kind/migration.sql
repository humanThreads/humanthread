-- 区分插件目录类别：基础依赖 vs 业务场景插件。
-- 现有条目全部是 Worker 运行所需的基础库，默认标为 runtime_dependency。
ALTER TABLE `MarketplacePlugin`
  ADD COLUMN `catalogKind` VARCHAR(24) NOT NULL DEFAULT 'runtime_dependency' AFTER `compatibility`;
