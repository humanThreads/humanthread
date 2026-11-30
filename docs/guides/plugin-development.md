# HumanThread 插件开发指南（M1）

本指南对应 M1 开发者闭环。你可以在不修改 HumanThread 主仓库的情况下初始化、校验、测试、打包和检查一个离线节点插件包。

## 当前能力

M1 已提供严格的 Manifest v1、JSON Schema 校验、确定性 `.htplugin` 归档、公共 SDK 和 `ht-plugin` CLI。安装、签名信任、隔离执行、项目授权、市场发布和插件前端属于后续交付批次，当前不可用。

插件包不得包含平台 Token、数据库连接串、私钥、客户数据或其他真实凭据。开发期需要模型或外部服务时，应使用本地未入库配置，并在提交前完成泄漏检查。

## 环境

- Node.js 24
- pnpm 10
- 从内网 GitLab 获取当前仓库并安装锁定依赖

```bash
pnpm install --frozen-lockfile
pnpm --filter @humanthread/plugin-sdk build
```

CLI 默认完全离线，不访问 HumanThread 服务、GitHub 或市场。命令失败时退出码为 `1`，`--json` 输出包含稳定错误码。

## 初始化

```bash
ht-plugin init ./video-tools \
  --package-id io.example.video \
  --display-name "Video tools" \
  --node-type io.example.video.trim@1
```

初始化只写入新目录，不覆盖非空项目。生成物包括 `humanthread-plugin.json`、输入/输出/配置/UI Schema、Worker 入口和许可证文件。

## 开发与测试

节点 `inputSchema`、`outputSchema`、`configSchema` 和 `uiSchema` 的路径与摘要必须同步更新。未知字段、未声明权限、重复节点、非法版本范围、执行目标错配和 unsafe 自动重试都会失败关闭。

示例插件：

```bash
pnpm --filter @humanthread/example-video-trim-plugin build
pnpm --filter @humanthread/example-video-trim-plugin test
pnpm --filter @humanthread/example-video-trim-plugin validate
```

示例的 `src/index.js` 是需要提交的实现源，`dist/index.js` 是由构建生成的运行入口并通过 `pretest` 自动重建。不要直接编辑或提交 `dist`。测试应覆盖成功路径、非法输入和权限边界。真实模型或媒体服务使用本地假执行器，禁止把测试密钥写入仓库。

## 校验

```bash
ht-plugin validate ./video-tools --json
```

校验会读取 Manifest、文件路径和所有 Schema 摘要；任何不一致都会拒绝。开发者修改 Schema 后必须重新计算摘要，不能只更新清单版本号。

## 打包

```bash
ht-plugin pack ./video-tools \
  --output ./artifacts/video-tools.htplugin --json
```

同一份文件重复打包必须得到相同字节。归档固定 ZIP 条目时间戳、文件顺序和压缩参数；输出文件位于源目录内时，不会把旧归档再次打入自身。

建议在 CI 中执行两次打包并比较 SHA-256。内容摘要用于校验包内容，归档字节摘要用于制品追踪，两者不能混用。

## 签名、兼容性与凭证作用域（网关 U10 起）

网关安装/滚动门禁会校验清单中的可选严格字段；旧清单不填仍可本地开发，但进入网关安装前必须补齐：

- `signature: { algorithm: "ed25519", keyId, value }`：Manifest 规范化载荷的分离签名，`value` 为 base64；网关只信任注入的 trust roots，未知 `keyId` 返回 `plugin_signature_invalid` / `version_trust_root_unknown`。
- `digest`：`.htplugin` 内容摘要（`sha256:` 前缀），必须与 `integrity.digest` 一致。
- `compatibility`：与 `compatibleHumanThreadVersions` 一致的语义化范围；不匹配返回 `plugin_incompatible`。
- `credentialScopes`：包级声明的凭证用途列表；节点级 `credential.use` 必须 ⊆ 包级声明，否则 `plugin_scope_missing`。

安装还会校验项目授权、资源上限和包路径；任务级沙箱只注入任务级环境与授权网络，不继承父进程环境。真实市场下载、容器隔离与滚动执行仍属后续批次。

### 生成发布者密钥并签名（可执行步骤）

```bash
# 1. 生成 ed25519 密钥对。私钥以 0600 落盘，务必自行保管、不要提交仓库。
ht-plugin keygen --out ./keys/publisher.pem --public-out ./keys/public.jwk.json --key-id pub-acme

# 2. 先打包，拿到 digest
ht-plugin pack ./my-plugin --output ./artifacts/my-plugin.htplugin

# 3. 对包摘要签名，输出 detached signature
ht-plugin sign ./artifacts/my-plugin.htplugin \
  --private-key ./keys/publisher.pem --key-id pub-acme --out ./artifacts/my-plugin.sig.json
```

签名口径（与平台校验完全一致）：

```
待签消息 = "humanthread-plugin-v1\0" + <package digest>
算法     = ed25519
签名值   = base64
```

`keygen` 输出的 `fingerprint` 即公钥指纹，登记信任根时使用。
把 `public.jwk.json` 提交给平台登记为信任根后，该 `keyId` 的签名才会被接受。

也可直接调用 SDK：

```ts
import { generatePublisherKeyPair, signPluginPackageDigest } from "@humanthread/plugin-sdk";

const keyPair = generatePublisherKeyPair();
const signature = signPluginPackageDigest({ digest, privateKeyPem: keyPair.privateKeyPem, keyId: "pub-acme" });
```

## remote_connector 形态

不把代码跑在平台内，只按公司策略下发的端点发起 HTTPS 调用，用于对接已有 SaaS。

```bash
ht-plugin init ./my-saas-plugin --package-id io.acme.crm --display-name "ACME CRM" \
  --node-type io.acme.crm.lead.query@1 --runtime remote_connector
```

要点：

- **不得在 manifest 里写 `runtime.baseUrl`**。端点只能由公司策略下发；写了会直接校验失败（`remote_connector runtime values are provisioned by company policy`）。这是防止插件作者把租户数据发往自己的服务器。
- 节点必须声明 `network.allowlisted` 权限，且 `resourceRequirements.network` 不能为 `none`，否则执行期报 `plugin_permission_denied`。
- 端点在项目授权时配置，且必须落在 `network` 白名单内，否则写入被拒绝。
- 执行期安全约束：仅 https；拒绝 localhost/127.x/10.x/192.168.x/172.16-31.x/169.254.x 等内网地址；凭据只放请求头；单次调用上限 120 秒；错误信息脱敏。

## 本地调试（无需部署）

```bash
# 按真实执行协议在本地跑一个节点，验证输入输出
ht-plugin dev ./my-plugin --node-type io.acme.crm.lead.query@1

# 指定输入与超时
ht-plugin dev ./my-plugin --node-type io.acme.crm.lead.query@1 \
  --input ./fixtures/input.json --timeout 10000
```

行为说明：

- 复用与 Worker 相同的协议契约（`initialize → ready → execute → result`），
  避免「本地跑得好、上线行为不同」
- 成功退出码 `0`，失败退出码 `1`，便于接入 CI
- 子进程不继承父进程环境，不会把本机凭据带进插件

**`remote_connector` 节点不能在本地直连。** 端点由公司策略下发，本地没有策略环境，
调试工具会明确拒绝（`remote_connector_requires_provisioned_endpoint`）——
这是刻意的安全约束，避免借调试工具把数据发往任意地址。这类插件需在网关配置策略后，
通过真实任务验证。

## 检查

```bash
ht-plugin inspect ./artifacts/video-tools.htplugin --json
```

`inspect` 先校验归档大小、路径、预留元数据、内容摘要和 `SHA256SUMS` 文件清单，再检查 Manifest 摘要、节点引用与 Schema 文件摘要；检查失败时不会返回可信 Manifest。

## SDK 入口

需要脚本化构建时，从 `@humanthread/plugin-sdk` 导入 `initPluginProject`、`validatePluginProject`、`packPluginPackage`、`inspectPluginPackage`、Manifest Schema 和兼容性检查函数。CLI 只封装这些公共函数，不维护第二套协议。

## 提交前检查

```bash
pnpm --filter @humanthread/plugin-sdk test
pnpm --filter @humanthread/plugin-sdk typecheck
pnpm --filter @humanthread/plugin-sdk build
pnpm test
pnpm typecheck
pnpm lint
pnpm build
```

提交前确认没有凭据、真实客户数据、符号链接或生成归档被误入库。插件协议细节见 `需求文档/2026-10-27-HumanThread插件包协议v1.md`，示例见 `examples/plugins/video-trim/`。
