# 内网测试存储环境（脱敏记录）

- 用途：本地网关挂载后端（WebDAV / SFTP / MinIO）联调与烟测。
- 凭据位置：仅 `./.env.storage.local`（已被 `.gitignore` 忽略，权限 0600），
  变量名见 `.env.example` 中 `HUMANTHREAD_TEST_WEBDAV_*`、`HUMANTHREAD_TEST_SFTP_*`、
  `HUMANTHREAD_TEST_MINIO_*`。禁止把真实值写入仓库、任务、日志或文档。

## 2026-11-04 连通性与读写烟测结果

| 后端 | 连通性 | 读 | 写 | 删除 | 备注 |
| --- | --- | --- | --- | --- | --- |
| WebDAV | `PROPFIND /` → 207 | 支持 | 支持 | 支持 | **根目录只读**（PUT/DELETE 返回 405）；`/home/`、`/android/` 可写（PUT 201、DELETE 204） |
| SFTP | 密码登录成功，`pwd`=`/` | 支持 | 支持（仅 `/home`） | 支持 | 登录后根 `/` 不可写；`/home` 属主 `gelsang:users` 可写，`mkdir/put/get/rm/rmdir` 全通过 |
| MinIO (S3) | SigV4 `GET /` → 200，可列 bucket | 支持 | 支持 | 支持 | `create bucket/put/get/delete object/delete bucket` 全通过；端点 HTTP，测试桶用后即删 |

烟测使用一次性 `humanthread-smoke-<timestamp>` 路径/桶，结束后已清理；未读取或改动业务对象。

## 网关适配器与烟测

- 真实适配器已实现（库层）：`createWebdavBackendAdapter`、`createHostPathBackendAdapter`（nfs/pvc）、MinIO-CSI 物化卷校验；运行时接线待后续单元。
- 烟测：`node scripts/local-gateway/storage-smoke.mjs --dry-run` 只校验配置；`--live` 对可写集合做一次性 MKCOL/PUT/GET/DELETE 并清理，不打印凭据。2026-11-04 真实 WebDAV `--live` 已通过。

## 对网关挂载实现的约束

1. WebDAV 挂载点必须落在可写子集合（如 `/home/<project>`），不能直接挂根；需在配置校验中拒绝只读根。
2. SFTP 挂载点必须落在可写目录（当前为 `/home` 下），根路径不可写。
3. MinIO 按 S3 对象存储处理；是否允许直挂仍按既有设计：对象存储直挂返回
   `object_storage_requires_materialization`，需要本地物化后才能作为项目挂载。
