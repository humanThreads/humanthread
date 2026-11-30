# remote-health 示例插件

演示 `remote_connector` 形态：不把代码跑在平台内，只按清单声明的
`runtime.baseUrl` 发起 HTTPS 调用，即可接入任意外部 SaaS。

## 与 worker_process 的区别

| 项 | worker_process | remote_connector |
|---|---|---|
| 代码位置 | 打进 .htplugin，在 Worker 沙箱执行 | 不执行本地代码 |
| 接入成本 | 需打包、签名、发版 | 只需声明端点与凭据 |
| 适用 | 需要本地计算/文件处理 | 对接已有 SaaS API |

## 安全约束（由 Worker 强制执行）

- 仅允许 https
- 拒绝 localhost / 127.x / 10.x / 192.168.x / 172.16-31.x / 169.254.x 等内网地址
- 凭据只放请求头，不进入 URL 与请求体
- 超时上限 120s
- 错误信息脱敏，不泄漏内部地址与对端响应体
