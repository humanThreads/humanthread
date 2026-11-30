-- 项目对名册精确版本的授权；只新增一张表与内部外键。
CREATE TABLE `ExpertTeamProjectGrantRecord` (
    `id` CHAR(32) NOT NULL,
    `projectDigest` CHAR(32) NOT NULL,
    `rosterId` CHAR(32) NOT NULL,
    `rosterVersionId` CHAR(32) NOT NULL,
    `status` VARCHAR(16) NOT NULL DEFAULT 'active',
    `grantedByDigest` CHAR(32) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,
    `revokedAt` DATETIME(3) NULL,

    UNIQUE INDEX `RosterGrant_project_roster_version_key`(`projectDigest`, `rosterId`, `rosterVersionId`),
    INDEX `RosterGrant_project_status_idx`(`projectDigest`, `status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `ExpertTeamProjectGrantRecord` ADD CONSTRAINT `ExpertTeamProjectGrantRecord_rosterVersionId_fkey` FOREIGN KEY (`rosterVersionId`) REFERENCES `ExpertTeamRosterVersionRecord`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
