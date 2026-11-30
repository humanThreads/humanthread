ALTER TABLE `SmartTeamDefinitionRecord`
    MODIFY COLUMN `projectDigest` CHAR(32) NULL,
    ADD COLUMN `spaceId` VARCHAR(96) NULL;

UPDATE `SmartTeamDefinitionRecord` AS r
JOIN `Project` AS p ON p.id = (
    SELECT p2.id FROM `Project` AS p2
    WHERE MD5(CONCAT('humanthread.smart-team.project', CHAR(0), p2.id)) = r.projectDigest
    LIMIT 1
)
SET r.spaceId = p.spaceId
WHERE r.projectDigest IS NOT NULL;

CREATE INDEX `SmartTeamDefinitionRecord_spaceId_updatedAt_idx`
    ON `SmartTeamDefinitionRecord` (`spaceId`, `updatedAt`);

CREATE TABLE `SmartTeamProjectGrant` (
    `id` CHAR(32) NOT NULL,
    `spaceId` VARCHAR(96) NOT NULL,
    `teamId` CHAR(32) NOT NULL,
    `projectDigest` CHAR(32) NOT NULL,
    `status` VARCHAR(24) NOT NULL,
    `createdByDigest` CHAR(32) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,
    PRIMARY KEY (`id`),
    UNIQUE INDEX `SmartTeamProjectGrant_teamId_projectDigest_key` (`teamId`, `projectDigest`),
    INDEX `SmartTeamProjectGrant_spaceId_status_updatedAt_idx` (`spaceId`, `status`, `updatedAt`),
    INDEX `SmartTeamProjectGrant_projectDigest_status_idx` (`projectDigest`, `status`),
    CONSTRAINT `SmartTeamProjectGrant_teamId_fkey` FOREIGN KEY (`teamId`) REFERENCES `SmartTeamDefinitionRecord` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
