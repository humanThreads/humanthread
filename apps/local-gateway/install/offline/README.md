# 离线安装包（air-gapped / 无外网出口）

本目录用于内网无外网出口时的本地网关安装：先在可联网环境生成并签名发布物，
再整体拷贝进目标 Linux 主机，用 `verify-offline-bundle.mjs` 只读校验后交给
`../linux/install.sh` 完成原生 systemd 安装。

## 1. 离线包内容

| 文件 | 说明 |
| --- | --- |
| `humanthread-gateway-<version>.tar.gz` | 网关发布 bundle（含 `package.json`、`dist/index.js` 与运行依赖） |
| `humanthread-gateway-<version>.manifest.json` | 校验清单：`sha256`、`sizeBytes`、版本、可选 `signature` |
| `humanthread-gateway-<version>.tar.gz.sig` | 可选签名文件（cosign / notation），由发布流水线生成 |

`manifest.json` 格式（schemaVersion 1）：

```json
{
  "schemaVersion": 1,
  "artifact": "humanthread-local-gateway",
  "version": "0.1.6",
  "bundle": "humanthread-gateway-0.1.6.tar.gz",
  "sha256": "sha256:<64-hex>",
  "sizeBytes": 12345678,
  "createdAt": "2026-11-04T00:00:00.000Z",
  "signature": { "method": "cosign", "file": "humanthread-gateway-0.1.6.tar.gz.sig" }
}
```

## 2. 离线校验（只读、不联网、不改宿主）

```bash
node verify-offline-bundle.mjs \
  --bundle humanthread-gateway-0.1.6.tar.gz \
  --manifest humanthread-gateway-0.1.6.manifest.json \
  --require-signature \
  --key cosign.pub
```

校验项（全部 fail closed，失败退出码 2）：

1. bundle 存在、manifest 可解析且字段合法；
2. manifest 的 `sha256` / `sizeBytes` 与 bundle 实际一致；
3. bundle 内包含 `package.json` 与 `dist/index.js`，且拒绝绝对路径与 `..` 穿越；
4. `--require-signature`（或 manifest 声明了签名）时必须验签成功；
   **找不到 cosign/notation 时同样失败**，不会静默跳过。

签名参数：

- cosign：`--key <cosign.pub>`；keyless 用 `--certificate-identity <id>` +
  `--certificate-oidc-issuer <issuer>`；
- notation：`--signature` 仅作占位，`notation verify <bundle>` 由目标机的
  notation trust store 决定信任根。

## 3. 离线安装（无外网）

一次性 token 只走标准输入，禁止出现在命令行：

```bash
read -rsp '请粘贴一次性绑定码: ' HT_BINDING_TOKEN; echo
printf '%s\n' "$HT_BINDING_TOKEN" | sudo bash ../linux/install.sh --binding-token-stdin \
  --platform-url https://platform.internal \
  --company-ref <ref> --ha-group-ref <ref> \
  --installation-id <id> --role leader \
  --release-bundle /media/usb/humanthread-gateway-0.1.6.tar.gz \
  --release-digest sha256:<manifest 中的 sha256> \
  --signature-required \
  --signature-file /media/usb/humanthread-gateway-0.1.6.tar.gz.sig \
  --signature-key /media/usb/cosign.pub \
  --probes /media/usb/probes.json
```

`install.sh` 会在改动宿主前完成摘要 → 签名 → 包结构 → 依赖 → 8 步就绪门禁校验；
任一步失败都会以非零退出且不改动宿主（详见 `../linux/install.sh` 头部退出码说明）。
需要演练时可加 `--dry-run`，只打印安装计划。

## 4. 已知限制（待目标机验证）

- cosign / notation 的真实验签（含 keyless 证书链、notation trust store）未在目标机验证，
  标记为 **待验证**；离线包格式与脚本路径已由 `verify-offline-bundle.test.mjs` 覆盖。
- 真实 systemd 环境下的 `systemctl enable --now`、`systemd-analyze verify` 与
  `ProtectSystem=strict` 等加固项未在目标机验证，标记为 **待验证**。
- 本目录脚本只做只读校验，不负责构建 bundle；bundle 由发布流水线产出。
