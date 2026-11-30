-- 任务/里程碑聊天室：仅新增房间、消息、读游标三张表及新表内部外键。
CREATE TABLE `ChatRoomRecord` (
    `id` CHAR(32) NOT NULL,
    `kind` VARCHAR(16) NOT NULL,
    `projectDigest` CHAR(32) NOT NULL,
    `targetDigest` CHAR(32) NOT NULL,
    `lastSequence` INTEGER NOT NULL DEFAULT 0,
    `status` VARCHAR(16) NOT NULL DEFAULT 'active',
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `ChatRoom_kind_project_target_key`(`kind`, `projectDigest`, `targetDigest`),
    INDEX `ChatRoom_project_kind_idx`(`projectDigest`, `kind`, `updatedAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `ChatMessageRecord` (
    `id` CHAR(32) NOT NULL,
    `roomId` CHAR(32) NOT NULL,
    `sequence` INTEGER NOT NULL,
    `clientMessageIdDigest` CHAR(32) NOT NULL,
    `authorDigest` CHAR(32) NOT NULL,
    `body` TEXT NOT NULL,
    `replyToId` CHAR(32) NULL,
    `quotedMessageIds` JSON NOT NULL,
    `mentionedUserDigests` JSON NOT NULL,
    `attachmentIds` JSON NOT NULL,
    `linkedRoomIds` JSON NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `ChatMessage_room_sequence_key`(`roomId`, `sequence`),
    UNIQUE INDEX `ChatMessage_room_client_key`(`roomId`, `clientMessageIdDigest`),
    INDEX `ChatMessage_room_created_idx`(`roomId`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `ChatReadCursorRecord` (
    `id` CHAR(32) NOT NULL,
    `roomId` CHAR(32) NOT NULL,
    `actorDigest` CHAR(32) NOT NULL,
    `lastSequence` INTEGER NOT NULL DEFAULT 0,
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `ChatCursor_room_actor_key`(`roomId`, `actorDigest`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `ChatMessageRecord` ADD CONSTRAINT `ChatMessageRecord_roomId_fkey` FOREIGN KEY (`roomId`) REFERENCES `ChatRoomRecord`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE `ChatReadCursorRecord` ADD CONSTRAINT `ChatReadCursorRecord_roomId_fkey` FOREIGN KEY (`roomId`) REFERENCES `ChatRoomRecord`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
