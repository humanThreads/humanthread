-- 专家协作尝试的认领与续租元数据；只扩展新表，不改旧 Loop/AgentRun 表。
ALTER TABLE `CollaborationAttemptRecord`
    ADD COLUMN `leaseOwnerDigest` CHAR(32) NULL,
    ADD COLUMN `leaseExpiresAt` DATETIME(3) NULL,
    ADD COLUMN `claimedAt` DATETIME(3) NULL,
    ADD COLUMN `lastHeartbeatAt` DATETIME(3) NULL;

CREATE INDEX `CollabAttempt_status_expires_idx` ON `CollaborationAttemptRecord`(`status`, `leaseExpiresAt`);
