-- DropForeignKey
ALTER TABLE `Project` DROP FOREIGN KEY `Project_spaceTeamId_fkey`;

-- AlterTable
ALTER TABLE `Project` MODIFY `spaceTeamId` CHAR(32) NOT NULL;

-- AddForeignKey
ALTER TABLE `Project` ADD CONSTRAINT `Project_spaceTeamId_fkey` FOREIGN KEY (`spaceTeamId`) REFERENCES `SpaceTeam`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

