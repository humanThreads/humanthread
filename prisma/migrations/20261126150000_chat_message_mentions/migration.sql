-- 消息 @ 提及：记录被提及的项目 / 知识库文档 / 智能员工，
-- 供智能团队执行时按对象取上下文；旧消息该列为 NULL。
ALTER TABLE ChatMessageRecord
  ADD COLUMN mentions JSON NULL AFTER mentionedUserDigests;
