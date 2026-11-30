import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const manifestPath = fileURLToPath(new URL("../../deploy/local-gateway/k8s/gateway.yaml", import.meta.url));
const rbacPath = fileURLToPath(new URL("../../deploy/local-gateway/k8s/rbac.yaml", import.meta.url));
const template = await readFile(manifestPath, "utf8");
const rbac = await readFile(rbacPath, "utf8");
const digest = `sha256:${"a".repeat(64)}`;
const manifest = template
  .replaceAll("${HUMANTHREAD_GATEWAY_IMAGE}", `registry.internal/humanthread/local-gateway@${digest}`)
  .replaceAll("${HUMANTHREAD_GATEWAY_IMAGE_DIGEST}", digest)
  .replaceAll("${HUMANTHREAD_GATEWAY_PLATFORM_URL}", "https://platform.internal")
  .replaceAll("${HUMANTHREAD_GATEWAY_PLATFORM_API_URL}", "https://platform.internal/ht-stage")
  .replaceAll("${HUMANTHREAD_GATEWAY_COMPANY_REF}", "company-fixture")
  .replaceAll("${HUMANTHREAD_GATEWAY_HA_GROUP_REF}", "ha-group-fixture")
  .replaceAll("${HUMANTHREAD_GATEWAY_BINDING_TOKEN_REF}", "binding-fixture")
  .replaceAll("${HUMANTHREAD_GATEWAY_INSTALLATION_ID}", "installation-fixture")
  .replaceAll("${HUMANTHREAD_GATEWAY_ROLE}", "leader");

assert.match(manifest, /kind: PersistentVolumeClaim/u);
assert.match(manifest, /kind: ConfigMap[\s\S]*name: humanthread-gateway-settings/u);
assert.doesNotMatch(manifest, /kind: Secret|secretKeyRef/u);
assert.match(manifest, /HUMANTHREAD_GATEWAY_PLATFORM_URL/u);
assert.match(manifest, /HUMANTHREAD_GATEWAY_ROLE: leader/u);
assert.match(manifest, /ReadWriteOnce/u);
assert.ok(manifest.includes(`image: registry.internal/humanthread/local-gateway@${digest}`));
assert.doesNotMatch(template, /image:\s*[^\n{}]+(?:\n|$)/u);
assert.doesNotMatch(manifest, /\$\{[^}]+\}/u);
assert.match(manifest, /HUMANTHREAD_GATEWAY_IMAGE_DIGEST/u);
assert.doesNotMatch(manifest, /pending:\s*kubernetes_binding_token_delivery_not_implemented/u);
assert.doesNotMatch(manifest, /HUMANTHREAD_GATEWAY_MODEL_CONFIG_FILE/u);
assert.match(manifest, /name: NODE_EXTRA_CA_CERTS[\s\S]*value: \/var\/run\/secrets\/kubernetes\.io\/serviceaccount\/ca\.crt/u);
assert.match(manifest, /readinessProbe:/u);
assert.match(manifest, /livenessProbe:/u);
assert.match(manifest, /securityContext:/u);
assert.match(manifest, /volumeMounts:[\s\S]*name: worker-data[\s\S]*mountPath: \/data/u);
assert.match(manifest, /volumeMounts:[\s\S]*name: gateway-logs[\s\S]*mountPath: \/logs/u);
assert.match(manifest, /kind: PersistentVolumeClaim[\s\S]*name: humanthread-gateway-logs/u);
assert.match(manifest, /HUMANTHREAD_GATEWAY_LOGS_DIR: \/logs/u);
assert.match(manifest, /volumes:[\s\S]*name: worker-data[\s\S]*claimName: humanthread-worker-data/u);
assert.match(manifest, /strategy:\s*\n\s*type: Recreate/u);
assert.doesNotMatch(manifest, /:latest(?:\s|$)/u);
assert.match(rbac, /kind: ServiceAccount/u);
assert.match(rbac, /resources: \["deployments"\]/u);
assert.match(rbac, /verbs: \["get"\]/u);
assert.doesNotMatch(rbac, /verbs: \["\*"\]/u);
console.log("local_gateway_k8s_smoke_ok");
