-- 网关节点版本与镜像摘要，用于企业设置页展示和升级判断；只扩展新网关表。
ALTER TABLE `GatewayNode`
    ADD COLUMN `agentVersion` VARCHAR(64) NULL,
    ADD COLUMN `imageDigest` VARCHAR(71) NULL;
