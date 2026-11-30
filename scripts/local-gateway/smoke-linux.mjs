import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const installerPath = fileURLToPath(new URL("../../apps/local-gateway/install/linux/install.sh", import.meta.url));
const installer = await readFile(installerPath, "utf8");

// 2026-11 起 Linux 安装器非交互：固定写入并启用 systemd 服务，不再询问是否开机启动。
assert.doesNotMatch(installer, /Add to startup\? \[Y\/N\]/u);
assert.match(installer, /systemctl daemon-reload/u);
assert.match(installer, /systemctl enable --now "\$SERVICE_NAME"/u);

// 一次性绑定码只经标准输入投递，不进入环境变量、argv 或历史。
assert.match(installer, /--binding-token-stdin\)/u);
assert.doesNotMatch(installer, /HUMANTHREAD_GATEWAY_BINDING_TOKEN=/u);
assert.match(installer, /HUMANTHREAD_GATEWAY_BINDING_TOKEN_REF=stdin/u);
assert.match(installer, /fail binding_token_ref_not_supported 2/u);
assert.match(installer, /fail binding_token_in_arguments 2/u);
assert.match(installer, /chmod 0?600 "\$temporary"/u);
assert.match(installer, /mv "\$temporary" "\$TOKEN_FILE"/u);

console.log("local_gateway_linux_smoke_ok");
