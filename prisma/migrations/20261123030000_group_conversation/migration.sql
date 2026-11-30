-- 用户拉起的任务群聊会话：只扩展新聊天室元数据，不改旧 Loop/Agent 表。
ALTER TABLE `ChatRoomRecord`
    ADD COLUMN `title` VARCHAR(191) NULL,
    ADD COLUMN `createdByDigest` CHAR(32) NULL,
    ADD COLUMN `participantDigests` JSON NULL,
    ADD COLUMN `taskDigests` JSON NULL;
