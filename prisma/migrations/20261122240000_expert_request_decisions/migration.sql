-- 协作请求的采纳/退回/补材料决定与后续请求关联；只扩展新表。
ALTER TABLE `CollaborationRequestRecord`
    ADD COLUMN `parentRequestId` CHAR(32) NULL,
    ADD COLUMN `decision` VARCHAR(16) NULL,
    ADD COLUMN `decisionReason` TEXT NULL,
    ADD COLUMN `decidedByDigest` CHAR(32) NULL,
    ADD COLUMN `decidedAt` DATETIME(3) NULL;

CREATE INDEX `CollabRequest_parent_idx` ON `CollaborationRequestRecord`(`parentRequestId`);
