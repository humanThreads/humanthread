# 上游鉴权 E2E 证据工具（HT100133 `upstream-auth-e2e`）

本文记录 `scripts/local-gateway/verify-upstream-auth-e2e.mjs` 的用途、执行方式、实测结果与未覆盖边界。

该工具用于把 HT100133 的 `upstream-auth-e2e` 从「无企业上游密钥，inconclusive」收口为**可本地复验的端到端证据**：验证网关 Relay 在真实 HTTP 链路上向上游注入的鉴权头正确、错误映射稳定、冻结 Key 越界被拒绝、凭据缺失 fail closed，并且密钥不出现在响应、日志与数据库中。

**它不验证真实商业 Provider 的可用性**。真实企业 Provider Key 仍未提供，相关场景保持「待验证」。

## 前置条件

- 网关已构建：`pnpm --filter @humanthread/local-gateway build`
- 无需任何外部网络、Redis、Kubernetes 或企业密钥；所有依赖都在本机临时目录内创建，结束后删除。

## 执行

```bash
node scripts/local-gateway/verify-upstream-auth-e2e.mjs --live
```

行为：

- 只接受 `--live`；无参数或未知参数打印用法并以退出码 `2` 结束。
- 在系统临时目录创建真实 SQLite 网关库（`openGatewayDatabase` 迁移）与 master key 文件（`loadOrCreateMasterKey`）。
- 启动**真实 HTTP 上游进程**（`node:http`，非进程内 mock）：OpenAI 兼容 `POST /v1/responses` 校验 `authorization: Bearer <预期 Key>`；Anthropic `POST /v1/messages` 校验 `x-api-key`。鉴权头不匹配返回 `401`，匹配返回 `200` 固定 JSON。
- 使用真实模块写入项目绑定、模型站点/路由与 Vault 凭据（AES-256-GCM，`createSqliteModelSiteStore` + `createSqliteVaultStore`）。
- 用 `initializeModelRelay` + 真实 `node:http` 网关（`handleGatewayHttpRequest`）挂载 Relay；临时 Key（`createSqliteTemporaryKeyStore` + `issueTaskModelKey`）通过真实 HTTP 请求进入 Relay，上游用真实 `fetch` 访问。
- 上游记录只保留鉴权头的 **hash 前缀与长度**，不保存、不打印明文。
- 逐条输出 `check=<name> status=passed|failed detail=...`；全部通过后输出 `upstream_auth_e2e_ok checks=7 upstream=strict-local-http` 并以退出码 `0` 结束。

## 检查项（7 项）与稳定错误码

| # | check | 验证内容 | 实测结果 |
| --- | --- | --- | --- |
| 1 | `valid_key_relay_200_upstream_bearer` | 有效临时 Key → Relay `200`；上游真实收到 `Bearer`，鉴权头 hash 前缀与长度匹配预期 Key | `status=200 upstream_calls=1 bearer=matched hash_prefix=918cab50 auth_len=53` |
| 2 | `invalid_key_rejected_zero_upstream_calls` | 错误临时 Key → Relay `401 gateway_model_key_invalid`，上游零调用 | `status=401 error=gateway_model_key_invalid upstream_calls_delta=0 total=1` |
| 3 | `frozen_key_scope_mismatch_rejected` | 冻结 Key 绑定的站点/路由与本次解析出的路由不一致 → Relay `403 gateway_model_scope_mismatch`，上游零调用 | `status=403 error=gateway_model_scope_mismatch upstream_calls_delta=0 total=1` |
| 4 | `vault_credential_missing_fail_closed` | Vault 凭据被删除 → Relay `503 gateway_upstream_authentication_unavailable`，上游零调用（fail closed） | `status=503 error=gateway_upstream_authentication_unavailable upstream_calls_delta=0 total=1` |
| 5 | `anthropic_protocol_x_api_key` | Anthropic 协议 → 上游收到 `x-api-key`，鉴权头匹配，Relay `200` | `status=200 protocol=anthropic auth=x-api-key matched=true hash_prefix=d334d1b5 auth_len=55 upstream_calls_delta=1 total=2` |
| 6 | `upstream_401_stable_error` | 上游鉴权头错误返回 `401` → Relay 稳定映射为 `503 gateway_upstream_unavailable`（仓储代码无 `gateway_upstream_authentication_failed` 码），响应不含上游 Key | `status=503 error=gateway_upstream_unavailable upstream_status=401 upstream_calls_delta=1 total=3 leaked=0` |
| 7 | `secrets_not_leaked` | 响应体、上游请求日志、临时目录全部文件（含 SQLite 库与 master key 文件）均不含 10 个明文密钥/临时 Key | `responses=6 log_records=3 secrets_scanned=10 leaked=0` |

> 说明：hash 前缀与鉴权头长度为每次随机生成，上表为一次实测输出；复验时数值变化属预期，`status` 与错误码必须一致。

## 配套测试

```bash
node --test scripts/local-gateway/verify-upstream-auth-e2e.test.mjs
```

结果：`tests 3 / pass 3 / fail 0`，覆盖：

1. 无 `--live` 时打印用法并以退出码 `2` 结束；
2. `--live` 在临时环境完整跑通（≥6 项检查全部 `status=passed`，最终输出 `upstream_auth_e2e_ok`）；
3. 上游 `401` 负例在实时运行中稳定映射为 `gateway_upstream_unavailable`，且输出不含上游 Key 明文。

## 安全与清理

- 上游 Key、临时 Key、master key 全部在运行时随机生成，只存在于内存与临时目录；脚本只输出鉴权头 hash 前缀/长度。
- 上游请求记录不含原始 `authorization` / `x-api-key`。
- 临时目录（SQLite 库、master key 文件）在结束时递归删除；脚本不会写入仓库或持久目录。
- 复验前建议运行 `node scripts/check-platform-secrets.mjs`（当前通过，输出 `platform_secret_scan_ok`）。

## 未覆盖边界（如实标注）

- **真实企业 Provider Key 未提供**：本工具使用随机生成的本地预期 Key，证明的是网关「鉴权注入/错误映射/不泄漏」闭环，不等价于商业 Provider 可用性（额度、限流、模型可用性、真实网络策略）验证；相关项保持**待验证**。
- 未验证真实供应商的 TLS 证书、代理、出口白名单与超时行为；本工具链路全部在 `127.0.0.1` 回环。
- 未验证多上游站点并发、故障转移与限流退避（属其他验收项）。
- Relay 将上游 `401` 稳定映射为 `503 gateway_upstream_unavailable`；「上游鉴权失败」与「上游不可达」共用该码，前端/运维需结合上游探针区分。
- 本工具使用 SQLite 临时 Key 存储；Relay 查询任务预算时使用的 `taskId` 是该存储内的摘要键，脚本通过 `temporaryKeys.findActive()` 读取实际存储键后登记预算，确保与 Relay 查询键一致。平台运行时把原始任务 ID 写入预算、与摘要键是否一致不在本验收项内，未在本工具中验证。

## 建议写入 HT100133 的证据文案

- 命令：`node scripts/local-gateway/verify-upstream-auth-e2e.mjs --live` → 退出码 `0`，`upstream_auth_e2e_ok checks=7 upstream=strict-local-http`，7/7 检查 `passed`。
- 鉴权头 `hash_prefix` 每次运行为随机 Key 的派生值，仅用于本次比对，不应作为固定期望值；`upstream_calls_delta` 表示该检查期间新增的上游调用数。
- 配套测试：`node --test scripts/local-gateway/verify-upstream-auth-e2e.test.mjs` → 3/3 通过。
- 密钥扫描：`node scripts/check-platform-secrets.mjs` → `platform_secret_scan_ok`。
- 覆盖：有效 Key 注入 `Bearer`、Anthropic `x-api-key`、错误 Key `401 gateway_model_key_invalid`、上游 401 → `503 gateway_upstream_unavailable`、Vault 缺失 → `503 gateway_upstream_authentication_unavailable`、冻结 Key 越界 `403 gateway_model_scope_mismatch`、响应/日志/数据库零明文泄漏。
- 边界：真实商业 Provider Key 未提供，真实 Provider 可用性仍为**待验证**；本工具只证明鉴权注入、错误映射与不泄漏。
