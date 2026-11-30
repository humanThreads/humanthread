-- 专家团队名册：仅新增名册与不可变版本表及新表内部外键。
CREATE TABLE `ExpertTeamRosterRecord` (
    `id` CHAR(32) NOT NULL,
    `spaceDigest` CHAR(32) NOT NULL,
    `key` VARCHAR(64) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `status` VARCHAR(16) NOT NULL DEFAULT 'draft',
    `draftRevision` INTEGER NOT NULL DEFAULT 1,
    `publishedVersion` INTEGER NOT NULL DEFAULT 0,
    `draft` JSON NOT NULL,
    `sourceSmartTeamDigest` CHAR(32) NULL,
    `createdByDigest` CHAR(32) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `Roster_space_key_key`(`spaceDigest`, `key`),
    INDEX `Roster_space_status_idx`(`spaceDigest`, `status`, `updatedAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `ExpertTeamRosterVersionRecord` (
    `id` CHAR(32) NOT NULL,
    `rosterId` CHAR(32) NOT NULL,
    `version` INTEGER NOT NULL,
    `checksum` CHAR(64) NOT NULL,
    `snapshot` JSON NOT NULL,
    `publishedByDigest` CHAR(32) NOT NULL,
    `publishedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `RosterVersion_roster_version_key`(`rosterId`, `version`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `ExpertTeamRosterVersionRecord` ADD CONSTRAINT `ExpertTeamRosterVersionRecord_rosterId_fkey` FOREIGN KEY (`rosterId`) REFERENCES `ExpertTeamRosterRecord`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
