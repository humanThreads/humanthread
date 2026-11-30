-- 专家协作执行合同：仅新增三张表及新表之间的内部外键。
-- 不修改 AgentRun、LoopRun、LoopNodeRun、GatewayTaskIntent 的既有唯一键和运行时。

CREATE TABLE `CollaborationRequestRecord` (
    `id` CHAR(32) NOT NULL,
    `projectDigest` CHAR(32) NOT NULL,
    `taskDigest` CHAR(32) NOT NULL,
    `createdByDigest` CHAR(32) NOT NULL,
    `status` VARCHAR(24) NOT NULL DEFAULT 'open',
    `revision` INTEGER NOT NULL DEFAULT 1,
    `questionSnapshot` JSON NOT NULL,
    `expectedArtifact` JSON NULL,
    `budgetVersion` INTEGER NOT NULL DEFAULT 1,
    `budgetLimitMicroUsd` INTEGER NOT NULL DEFAULT 0,
    `budgetReservedMicroUsd` INTEGER NOT NULL DEFAULT 0,
    `budgetSpentMicroUsd` INTEGER NOT NULL DEFAULT 0,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `CollabRequest_project_task_status_idx`(`projectDigest`, `taskDigest`, `status`, `createdAt`),
    INDEX `CollabRequest_task_status_idx`(`taskDigest`, `status`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `CollaborationAttemptRecord` (
    `id` CHAR(32) NOT NULL,
    `requestId` CHAR(32) NOT NULL,
    `attemptNo` INTEGER NOT NULL,
    `actorDigest` CHAR(32) NOT NULL,
    `capabilityVersionDigest` CHAR(32) NOT NULL,
    `executionTarget` VARCHAR(24) NOT NULL,
    `leaseGeneration` INTEGER NOT NULL DEFAULT 1,
    `status` VARCHAR(24) NOT NULL,
    `requestRevision` INTEGER NOT NULL,
    `artifactVersion` VARCHAR(191) NULL,
    `resultFingerprint` CHAR(64) NULL,
    `resultSnapshot` JSON NULL,
    `startedAt` DATETIME(3) NOT NULL,
    `finishedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `CollabAttempt_request_attempt_key`(`requestId`, `attemptNo`),
    INDEX `CollabAttempt_request_status_idx`(`requestId`, `status`),
    INDEX `CollabAttempt_status_lease_idx`(`status`, `leaseGeneration`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `CollaborationCommandReceiptRecord` (
    `id` CHAR(32) NOT NULL,
    `requestId` CHAR(32) NOT NULL,
    `commandIdDigest` CHAR(32) NOT NULL,
    `kind` VARCHAR(24) NOT NULL,
    `fingerprint` CHAR(64) NOT NULL,
    `attemptId` CHAR(32) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `CollabReceipt_request_command_key`(`requestId`, `commandIdDigest`),
    INDEX `CollabReceipt_request_created_idx`(`requestId`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `CollaborationAttemptRecord` ADD CONSTRAINT `CollaborationAttemptRecord_requestId_fkey` FOREIGN KEY (`requestId`) REFERENCES `CollaborationRequestRecord`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE `CollaborationCommandReceiptRecord` ADD CONSTRAINT `CollaborationCommandReceiptRecord_requestId_fkey` FOREIGN KEY (`requestId`) REFERENCES `CollaborationRequestRecord`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
