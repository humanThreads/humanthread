-- 候选结构变更：从 origin/main 042b40a2989a0c4ced36521ab8c6d61f09da8ff8 模型离线生成。
-- 未执行、非幂等。应用前须与目标结构重新比对并审核 DDL 锁、容量和查询计划。
-- 本文件不包含数据回填，不授权连接或修改任何数据库。
ALTER TABLE `LoopRun` ADD COLUMN `repairTaskId` CHAR(32) NULL;

CREATE TABLE `WorkerClaimScanCursor` (
    `id` CHAR(32) NOT NULL,
    `sessionDigest` CHAR(32) NOT NULL,
    `filterDigest` CHAR(32) NOT NULL,
    `cursor` JSON NULL,
    `highWater` JSON NULL,
    `version` INTEGER NOT NULL DEFAULT 0,
    `updatedAt` DATETIME(3) NOT NULL,
    INDEX `WorkerClaimScanCursor_sessionDigest_idx`(`sessionDigest`),
    INDEX `WorkerClaimScanCursor_updatedAt_idx`(`updatedAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE INDEX `AgentRun_status_lease_id_idx` ON `AgentRun`(`status`, `leaseExpiresAt`, `id`);
CREATE INDEX `LoopRun_engineKind_repairTaskId_status_finishedAt_id_idx` ON `LoopRun`(`engineKind`, `repairTaskId`, `status`, `finishedAt`, `id`);
CREATE INDEX `LNR_status_ready_created_id_idx` ON `LoopNodeRun`(`status`, `readyAt`, `createdAt`, `id`);
CREATE INDEX `LNR_status_updated_id_idx` ON `LoopNodeRun`(`status`, `updatedAt`, `id`);
CREATE INDEX `AR_type_status_expires_id_idx` ON `ApprovalRequest`(`type`, `status`, `expiresAt`, `id`);
