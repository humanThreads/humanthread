-- 尝试创建时冻结输入、模型站点策略、资源要求和输入产物版本；只扩展新表。
ALTER TABLE `CollaborationAttemptRecord`
    ADD COLUMN `inputSnapshot` JSON NULL,
    ADD COLUMN `modelPolicySnapshot` JSON NULL,
    ADD COLUMN `resourceRequirements` JSON NULL,
    ADD COLUMN `inputArtifactVersions` JSON NULL;
