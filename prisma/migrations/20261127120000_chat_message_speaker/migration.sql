-- 结构化发言人：智能团队/负责人/角色的回复不再是某个人的消息。
ALTER TABLE ChatMessageRecord
  ADD COLUMN speaker JSON NULL AFTER body;
