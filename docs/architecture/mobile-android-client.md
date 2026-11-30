# Android 客户端（Capacitor 壳）与 Jenkins 发布

日期：2026-09-12
状态：客户端工程与 APK 构建已落地并在本机产出可安装 APK；Jenkins 发布阶段已补充，
签名与 OSS 凭据、Android SDK 仍需在 Jenkins 侧配置后才能真正发布。

## 1. 方案

Android 客户端采用 Capacitor 壳复用现有响应式 Web 工作台，而不是新写原生业务：

- 原生工程：`apps/mobile-android`（Capacitor 8，`com.humanthread.mobile`）。
- 默认加载部署地址 `https://www.humanthread.cn`（`HUMANTHREAD_MOBILE_SERVER_URL` 可覆盖，
  支持私有化部署）。
- 本地 `www/` 仅作为离线占位页；启动后由 WebView 加载工作台，登录、任务、审批、
  文档等能力直接复用 Web 端。
- 已声明 `humanthread://open` 深链 intent-filter；由于远程页面尚未加载 Capacitor
  运行时，深链路由与原生返回键增强需要后续在 Web 端接入 Capacitor runtime，属未完成能力。

## 2. 构建

```bash
# 依赖：JDK 21、Android SDK（ANDROID_HOME/ANDROID_SDK_ROOT）
pnpm --filter @humanthread/mobile-android cap:sync
pnpm --filter @humanthread/mobile-android build:apk:debug   # 可安装的 debug APK
pnpm --filter @humanthread/mobile-android build:apk         # release；无签名时为 unsigned
```

- 输出目录：`apps/mobile-android/dist-android/`（已 Git 忽略）。
- 版本：`versionName` 取根 `package.json`（0.1.3），`versionCode = major*10000+minor*100+patch`。
- 签名（仅从环境变量读取，不落库）：
  - `HUMANTHREAD_ANDROID_KEYSTORE_PATH`
  - `HUMANTHREAD_ANDROID_KEYSTORE_PASSWORD`
  - `HUMANTHREAD_ANDROID_KEY_ALIAS`
  - `HUMANTHREAD_ANDROID_KEY_PASSWORD`
- `--require-signature` 在没有完整签名材料时直接失败，避免把未签名包当发布物。
- `scripts/setup-android-sdk.mjs` 支持在构建机上自举 cmdline-tools + platform 36 +
  build-tools 36.0.0；`ANDROID_HOME` 已存在时直接复用。

## 3. Jenkins

`Jenkinsfile` 新增两个阶段（默认关闭，由 `PUBLISH_ANDROID_APK` 开关启用）：

1. `Build Android APK`：使用 Jenkins 文件凭据 `humanthread-android-keystore` 与三个
   `string` 凭据注入签名材料，调用 `node scripts/build-apk.mjs --require-signature`，
   并归档 APK。
2. `Publish Android APK`：使用 OSS 凭据调用
   `scripts/releases/upload-release.mjs --product mobile --platform android --arch universal --publish`，
   写入 `downloads/releases/latest.json` 与
   `downloads/mobile/android/universal/<version>/HumanThread.apk`。

需要在 Jenkins 配置的凭据 ID：

| 凭据 ID | 类型 | 用途 |
|---|---|---|
| `humanthread-android-keystore` | Secret file | release keystore（`.jks`） |
| `humanthread-android-keystore-password` | Secret text | keystore 密码 |
| `humanthread-android-key-alias` | Secret text | key alias |
| `humanthread-android-key-password` | Secret text | key 密码 |
| `humanthread-oss-endpoint` | Secret text | OSS endpoint |
| `humanthread-oss-region` | Secret text | OSS region |
| `humanthread-oss-bucket` | Secret text | OSS bucket |
| `humanthread-oss-access-key-id` | Secret text | OSS AccessKeyId |
| `humanthread-oss-access-key-secret` | Secret text | OSS AccessKeySecret |

k8s-linux agent 需要 JDK 21；Android SDK 不存在时流水线会用
`apps/mobile-android/scripts/setup-android-sdk.mjs` 自举（要求 agent 具备 `curl`、`unzip`
且能访问 `dl.google.com`），否则阶段以 `android_toolchain_unconfigured` 明确失败。

## 4. 本机验证证据（2026-09-12）

- `pnpm --filter @humanthread/mobile-android test`：2 个测试文件、9 个用例通过。
- `pnpm --filter @humanthread/mobile-android typecheck`：通过。
- Debug APK：`HumanThread-0.1.3-android-debug.apk`，4144334 字节，
  `apksigner verify` 通过（Android Debug 证书 SHA-256
  `c9c7ee9f65e1b00a07079f6ec1195ffde43ad1fa6a04e3f82a8c471b335767ed`）。
- Release APK：`HumanThread-0.1.3-android.apk`，3175710 字节（未签名，等待 Jenkins 签名材料）。
- 签名链路演练：使用临时测试 keystore（已删除，不进入仓库）执行
  `build-apk.mjs --variant release --require-signature`，`apksigner verify` 通过
  （测试证书 SHA-256 `2759a43c...2cd063`），证明 Jenkins 注入签名材料后可产出可验证的签名 APK。
- 2026-09-12 首次发布（0.1.4，测试版）：debug 签名 APK 已上传
  `downloads/mobile/android/universal/0.1.4/HumanThread.apk`（SHA-256
  `64f424db...a2046`），官网 `/downloads` 通过 manifest 提供下载；正式签名版本仍待
  Jenkins 凭据配置后替换。
- `aapt2 dump badging`：`package=com.humanthread.mobile`、`versionCode=103`、
  `versionName=0.1.3`、`targetSdkVersion=36`、label `HumanThread`。
- 包内 `assets/capacitor.config.json`：`server.url=https://www.humanthread.cn`、
  `cleartext=false`。

## 5. 未完成 / 阻塞

- Jenkins 侧签名与 OSS 凭据、Android SDK/JDK 尚未配置：`PUBLISH_ANDROID_APK=true`
  的运行会在明确错误下失败，不会产出“假成功”。
- 远程 Web 工作台未接入 Capacitor 运行时，原生返回键、深链路由、状态栏/闪屏定制
  为后续工作。
- 应用图标/启动图仍为 Capacitor 默认资源。
- Google Play / 国内应用商店分发、隐私合规材料未配置；当前定位为官网 APK 直链下载。
- 真机冒烟验证未执行（本机未连接 Android 设备/模拟器）。
