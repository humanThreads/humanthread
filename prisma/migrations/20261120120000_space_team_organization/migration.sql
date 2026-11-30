-- AlterTable
ALTER TABLE `Project` ADD COLUMN `spaceTeamId` CHAR(32) NULL;

-- CreateTable
CREATE TABLE `SpaceTeam` (
    `id` CHAR(32) NOT NULL,
    `spaceId` VARCHAR(96) NOT NULL,
    `parentId` CHAR(32) NULL,
    `name` VARCHAR(191) NOT NULL,
    `path` VARCHAR(512) NOT NULL,
    `depth` INTEGER NOT NULL DEFAULT 0,
    `status` VARCHAR(32) NOT NULL DEFAULT 'active',
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `SpaceTeam_spaceId_status_idx`(`spaceId`, `status`),
    INDEX `SpaceTeam_spaceId_path_idx`(`spaceId`, `path`),
    UNIQUE INDEX `SpaceTeam_spaceId_parentId_name_key`(`spaceId`, `parentId`, `name`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `SpaceTeamMembership` (
    `id` CHAR(32) NOT NULL,
    `spaceId` VARCHAR(96) NOT NULL,
    `teamId` CHAR(32) NOT NULL,
    `subjectType` VARCHAR(16) NOT NULL,
    `subjectKey` CHAR(32) NOT NULL,
    `subjectId` VARCHAR(96) NOT NULL,
    `role` VARCHAR(32) NOT NULL DEFAULT 'member',
    `status` VARCHAR(32) NOT NULL DEFAULT 'active',
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `SpaceTeamMembership_spaceId_subjectType_subjectKey_idx`(`spaceId`, `subjectType`, `subjectKey`),
    INDEX `SpaceTeamMembership_spaceId_teamId_idx`(`spaceId`, `teamId`),
    UNIQUE INDEX `SpaceTeamMembership_teamId_subjectType_subjectKey_key`(`teamId`, `subjectType`, `subjectKey`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `Project_spaceTeamId_idx` ON `Project`(`spaceTeamId`);

-- AddForeignKey
ALTER TABLE `Project` ADD CONSTRAINT `Project_spaceTeamId_fkey` FOREIGN KEY (`spaceTeamId`) REFERENCES `SpaceTeam`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SpaceTeam` ADD CONSTRAINT `SpaceTeam_spaceId_fkey` FOREIGN KEY (`spaceId`) REFERENCES `Space`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SpaceTeam` ADD CONSTRAINT `SpaceTeam_parentId_fkey` FOREIGN KEY (`parentId`) REFERENCES `SpaceTeam`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SpaceTeamMembership` ADD CONSTRAINT `SpaceTeamMembership_teamId_fkey` FOREIGN KEY (`teamId`) REFERENCES `SpaceTeam`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SpaceTeamMembership` ADD CONSTRAINT `SpaceTeamMembership_spaceId_fkey` FOREIGN KEY (`spaceId`) REFERENCES `Space`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

