import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const pipeline = await readFile(new URL("../Jenkinsfile", import.meta.url), "utf8");
const releaseScript = await readFile(new URL("./jenkins-release.sh", import.meta.url), "utf8");

test("the internal pipeline rolls the existing company gateway by immutable digest", () => {
  const stage = /stage\('Deploy Local Gateway'\) \{[\s\S]*?\n    \}\n/u.exec(pipeline)?.[0] ?? "";
  assert.match(stage, /PUBLISH_LOCAL_GATEWAY_IMAGE/u);
  assert.match(stage, /scripts\/jenkins-release\.sh local-gateway/u);
  assert.match(stage, /LOCAL_GATEWAY_DIGEST/u);
  assert.doesNotMatch(stage, /ALIYUN|Hong Kong/u);
});

test("gateway deployment verifies its digest and preserves its storage and ingress", () => {
  const command = /local_gateway_release\(\)\s*\{([\s\S]*?)\n\}/u.exec(releaseScript)?.[1] ?? "";
  assert.match(command, /validate_digest/u);
  assert.match(command, /namespace="humanthread-gateway"/u);
  // 网关 Deployment/ConfigMap 有 V1/V2 两套命名，发布脚本必须两个都能识别。
  assert.match(command, /humanthread-local-gateway-v2/u);
  assert.match(command, /humanthread-local-gateway/u);
  assert.match(command, /humanthread-gateway-v2-settings/u);
  assert.match(command, /humanthread-gateway-settings/u);
  assert.match(command, /kubectl -n "\$namespace" get deployment "\$candidate"/u);
  assert.match(command, /kubectl -n "\$namespace" set image "deployment\/\$deployment"/u);
  assert.match(command, /HUMANTHREAD_GATEWAY_IMAGE_DIGEST.*\$\{image##\*@\}/u);
  assert.match(command, /kubectl -n "\$namespace" patch configmap "\$configmap"/u);
  assert.match(command, /set image "deployment\/\$deployment"/u);
  assert.match(command, /rollout status "deployment\/\$deployment"/u);
  assert.match(command, /https:\/\/gateway-e5025a48ddd456bd8df27bf64432cf06\.lucky37\.cn\/ready/u);
  assert.match(command, /\/management\/credentials/u);
  assert.doesNotMatch(command, /apply -f|delete deployment|replace --force/u);
});

test("local gateway release also advances the Worker image its pool creates", () => {
  const command = /local_gateway_release\(\)\s*\{([\s\S]*?)\n\}/u.exec(releaseScript)?.[1] ?? "";
  // 网关自己创建 Worker Pod，用的是 ConfigMap 里的 HUMANTHREAD_GATEWAY_WORKER_IMAGE。
  // 发布只改网关镜像而不同步这一项，Worker 会一直跑上一批的旧镜像。
  assert.match(command, /HUMANTHREAD_GATEWAY_WORKER_IMAGE/u);
  assert.match(command, /WORKER_STANDARD_DIGEST/u);
});
