-- 上架条目指向真实包版本：种子数据为 NULL，上架条目必须可追溯。
ALTER TABLE `MarketplacePlugin`
  ADD COLUMN `packageVersionId` CHAR(32) NULL AFTER `catalogKind`,
  ADD COLUMN `digest` CHAR(71) NULL AFTER `packageVersionId`;
