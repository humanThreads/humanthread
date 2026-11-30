-- 专家能力库：仅新增能力、版本、项目授权三张表及新表内部外键。
-- 不修改 AgentProfile、SmartTeamDefinitionRecord、LoopRun、AgentRun 的既有结构。

CREATE TABLE `ExpertCapabilityRecord` (
    `id` CHAR(32) NOT NULL,
    `spaceDigest` CHAR(32) NOT NULL,
    `key` VARCHAR(64) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `professionalSummary` TEXT NOT NULL,
    `status` VARCHAR(16) NOT NULL DEFAULT 'draft',
    `draftRevision` INTEGER NOT NULL DEFAULT 1,
    `publishedVersion` INTEGER NOT NULL DEFAULT 0,
    `definition` JSON NOT NULL,
    `agentProfileDigest` CHAR(32) NULL,
    `sourceKind` VARCHAR(16) NOT NULL,
    `sourceRef` VARCHAR(191) NOT NULL,
    `sourceVersion` VARCHAR(64) NULL,
    `createdByDigest` CHAR(32) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `Capability_space_key_key`(`spaceDigest`, `key`),
    INDEX `Capability_space_status_idx`(`spaceDigest`, `status`, `updatedAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `ExpertCapabilityVersionRecord` (
    `id` CHAR(32) NOT NULL,
    `capabilityId` CHAR(32) NOT NULL,
    `version` INTEGER NOT NULL,
    `checksum` CHAR(64) NOT NULL,
    `definition` JSON NOT NULL,
    `agentProfileDigest` CHAR(32) NULL,
    `publishedByDigest` CHAR(32) NOT NULL,
    `publishedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `CapabilityVersion_capability_version_key`(`capabilityId`, `version`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `ProjectCapabilityGrantRecord` (
    `id` CHAR(32) NOT NULL,
    `projectDigest` CHAR(32) NOT NULL,
    `capabilityId` CHAR(32) NOT NULL,
    `capabilityVersionId` CHAR(32) NOT NULL,
    `pluginKeys` JSON NOT NULL,
    `status` VARCHAR(16) NOT NULL DEFAULT 'active',
    `grantedByDigest` CHAR(32) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,
    `revokedAt` DATETIME(3) NULL,

    UNIQUE INDEX `CapabilityGrant_project_capability_version_key`(`projectDigest`, `capabilityId`, `capabilityVersionId`),
    INDEX `CapabilityGrant_project_status_idx`(`projectDigest`, `status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `ExpertCapabilityVersionRecord` ADD CONSTRAINT `ExpertCapabilityVersionRecord_capabilityId_fkey` FOREIGN KEY (`capabilityId`) REFERENCES `ExpertCapabilityRecord`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE `ProjectCapabilityGrantRecord` ADD CONSTRAINT `ProjectCapabilityGrantRecord_capabilityVersionId_fkey` FOREIGN KEY (`capabilityVersionId`) REFERENCES `ExpertCapabilityVersionRecord`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
