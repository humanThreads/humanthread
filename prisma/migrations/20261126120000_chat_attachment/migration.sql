-- 会话附件：图片与文件挂在消息上，供用户发送、智能员工读取。
-- 不挂在 TaskAttachment 下，因为会话可以不绑定任务。
CREATE TABLE ChatAttachment (
  id           CHAR(32)      NOT NULL,
  roomId       CHAR(32)      NOT NULL,
  storageKey   VARCHAR(512)  NOT NULL,
  originalName VARCHAR(191)  NOT NULL,
  mimeType     VARCHAR(191)  NOT NULL,
  byteSize     BIGINT        NOT NULL,
  uploadedById CHAR(32)      NOT NULL,
  deletedAt    DATETIME(3)   NULL,
  createdAt    DATETIME(3)   NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE INDEX ChatAttachment_storageKey_key (storageKey),
  INDEX ChatAttachment_room_created_idx (roomId, deletedAt, createdAt),
  CONSTRAINT ChatAttachment_roomId_fkey FOREIGN KEY (roomId)
    REFERENCES ChatRoomRecord (id) ON DELETE RESTRICT ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
