-- CreateTable
CREATE TABLE `SmartTeamDefinitionRecord` (
    `id` CHAR(32) NOT NULL,
    `spaceId` VARCHAR(96) NULL,
    `projectDigest` CHAR(32) NULL,
    `draft` JSON NOT NULL,
    `draftRevision` INTEGER NOT NULL DEFAULT 1,
    `publishedVersion` INTEGER NOT NULL DEFAULT 0,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `SmartTeamDefinitionRecord_projectDigest_updatedAt_idx`(`projectDigest`, `updatedAt`),
    INDEX `SmartTeamDefinitionRecord_spaceId_updatedAt_idx`(`spaceId`, `updatedAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `SmartTeamProjectGrant` (
    `id` CHAR(32) NOT NULL,
    `spaceId` VARCHAR(96) NOT NULL,
    `teamId` CHAR(32) NOT NULL,
    `projectDigest` CHAR(32) NOT NULL,
    `status` VARCHAR(24) NOT NULL,
    `createdByDigest` CHAR(32) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `SmartTeamProjectGrant_spaceId_status_updatedAt_idx`(`spaceId`, `status`, `updatedAt`),
    INDEX `SmartTeamProjectGrant_projectDigest_status_idx`(`projectDigest`, `status`),
    UNIQUE INDEX `SmartTeamProjectGrant_teamId_projectDigest_key`(`teamId`, `projectDigest`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `SmartTeamVersionRecord` (
    `id` CHAR(32) NOT NULL,
    `definitionId` CHAR(32) NOT NULL,
    `version` INTEGER NOT NULL,
    `sourceRevision` INTEGER NOT NULL,
    `snapshot` JSON NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `SmartTeamVersionRecord_definitionId_version_key`(`definitionId`, `version`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `SmartTeamRunRecord` (
    `id` CHAR(32) NOT NULL,
    `definitionId` CHAR(32) NOT NULL,
    `taskDigest` CHAR(32) NOT NULL,
    `publishedVersion` INTEGER NOT NULL,
    `stateRevision` INTEGER NOT NULL,
    `requestChecksum` CHAR(64) NOT NULL,
    `state` JSON NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `SmartTeamRunRecord_taskDigest_key`(`taskDigest`),
    INDEX `SmartTeamRunRecord_definitionId_createdAt_idx`(`definitionId`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `SmartTeamProjectGrant` ADD CONSTRAINT `SmartTeamProjectGrant_teamId_fkey` FOREIGN KEY (`teamId`) REFERENCES `SmartTeamDefinitionRecord`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SmartTeamVersionRecord` ADD CONSTRAINT `SmartTeamVersionRecord_definitionId_fkey` FOREIGN KEY (`definitionId`) REFERENCES `SmartTeamDefinitionRecord`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SmartTeamRunRecord` ADD CONSTRAINT `SmartTeamRunRecord_definitionId_fkey` FOREIGN KEY (`definitionId`) REFERENCES `SmartTeamDefinitionRecord`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

