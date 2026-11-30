#!/usr/bin/env bash
# HumanThread 本地网关：Kubernetes 资源生成器（HT100146）。
#
# 设计约束（见《本地网关 Web 重设计与 Worker 基础镜像挂载架构》§8.3）：
#   * 只生成资源清单，绝不接管集群：不 apply/create/delete、不 rollout、不打补丁；
#     人工审阅后执行 `kubectl apply -k <output-dir>` 完成部署；
#   * Ingress 固定使用 lucky37 class；
#   * 一次性绑定 token 只从标准输入读取，写进 0600 的 Secret 清单并只读挂载给容器，
#     不注入环境变量，绝不进入 argv/env/日志；
#   * 生成后回读 ConfigMap/Secret 失败或内容不一致时 fail closed（exit 3）；
#     --verify-cluster 额外以只读 kubectl get 校验集群内已有 ConfigMap/Secret（失败同样 exit 3）。
#
# 用法：
#   read -rsp '请粘贴一次性绑定码: ' HT_BINDING_TOKEN; echo
#   printf '%s\n' "$HT_BINDING_TOKEN" | bash install.sh --binding-token-stdin \
#     --platform-url https://platform.example.com \
#     --company-ref <ref> --ha-group-ref <32-hex> \
#     --installation-id <id> --role leader|standby \
#     --image-reference registry.example.com/humanthread/gateway@sha256:<64-hex> \
#     --image-digest sha256:<64-hex> \
#     --worker-image-reference registry.example.com/humanthread/worker@sha256:<64-hex> \
#     --worker-image-digest sha256:<64-hex> \
#     --output-dir ./humanthread-gateway-manifests \
#     [--namespace humanthread-gateway] [--public-host gateway-<ha-group>.lucky37.cn] \
#     [--storage-class <class>] [--storage-size 10Gi] [--worker-data-claim <pvc>] \
#     [--image-pull-secret harbor-registry] [--detect-storage-class] [--verify-cluster]
#
# 退出码：2 = 参数/依赖校验失败（未生成清单）；3 = ConfigMap/Secret 回读失败（fail closed）。

set -euo pipefail

PLATFORM_URL=""
COMPANY_REF=""
HA_GROUP_REF=""
BINDING_TOKEN_STDIN=0
INSTALLATION_ID=""
ROLE=""
IMAGE_DIGEST=""
IMAGE_REFERENCE=""
WORKER_IMAGE_DIGEST=""
WORKER_IMAGE_REFERENCE=""
IMAGE_PULL_SECRET="harbor-registry"
IMAGE_PULL_SECRET_EXPLICIT=0
NAMESPACE="humanthread-gateway"
STORAGE_CLASS=""
STORAGE_SIZE="10Gi"
WORKER_DATA_CLAIM=""
PROXY_ENABLED=1
INGRESS_ENABLED=0
DIRECT_ENABLED=0
INGRESS_CLASS=""
PUBLIC_HOST=""
TLS_SECRET=""
PUBLIC_ENDPOINT=""
OUTPUT_DIR=""
VERIFY_CLUSTER=0
DETECT_STORAGE_CLASS=0
BINDING_TOKEN=""

PORT="43180"
GATEWAY_SERVICE="humanthread-local-gateway"
SETTINGS_CONFIGMAP="humanthread-gateway-settings"
BINDING_SECRET=""

usage() {
  cat <<'USAGE'
HumanThread 本地网关 Kubernetes 资源生成器（只生成，不接管集群）。

把一次性绑定 token 通过标准输入提供（不要放进命令行）：

  read -rsp '请粘贴一次性绑定码: ' HT_BINDING_TOKEN; echo
  printf '%s\n' "$HT_BINDING_TOKEN" | bash install.sh --binding-token-stdin \
    --platform-url https://platform.example.com \
    --company-ref <ref> --ha-group-ref <32-hex> \
    --installation-id <id> --role leader \
    --image-reference registry.example.com/humanthread/gateway@sha256:<64-hex> \
    --image-digest sha256:<64-hex> \
    --worker-image-reference registry.example.com/humanthread/worker@sha256:<64-hex> \
    --worker-image-digest sha256:<64-hex> \
    --output-dir ./humanthread-gateway-manifests

生成后人工审阅清单，再按脚本输出的提示手动应用。
USAGE
}

fail() {
  printf '%s\n' "$1" >&2
  exit "${2:-2}"
}

require_value() {
  if [ "$1" -lt 2 ]; then
    fail "missing_argument_$2" 2
  fi
}

ORIGINAL_ARGUMENT_TEXT="$*"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --platform-url)
      require_value "$#" platform_url; PLATFORM_URL="$2"; shift 2 ;;
    --company-ref)
      require_value "$#" company_ref; COMPANY_REF="$2"; shift 2 ;;
    --ha-group-ref)
      require_value "$#" ha_group_ref; HA_GROUP_REF="$2"; shift 2 ;;
    --binding-token-stdin)
      BINDING_TOKEN_STDIN=1; shift ;;
    --binding-token-ref)
      # 兼容旧参数名，但拒绝任何 argv 形态的一次性令牌投递，避免继续暴露在进程列表/历史中。
      fail binding_token_ref_not_supported 2 ;;
    --installation-id)
      require_value "$#" installation_id; INSTALLATION_ID="$2"; shift 2 ;;
    --role)
      require_value "$#" role; ROLE="$2"; shift 2 ;;
    --image-digest)
      require_value "$#" image_digest; IMAGE_DIGEST="$2"; shift 2 ;;
    --image-reference)
      require_value "$#" image_reference; IMAGE_REFERENCE="$2"; shift 2 ;;
    --worker-image-digest)
      require_value "$#" worker_image_digest; WORKER_IMAGE_DIGEST="$2"; shift 2 ;;
    --worker-image-reference)
      require_value "$#" worker_image_reference; WORKER_IMAGE_REFERENCE="$2"; shift 2 ;;
    --image-pull-secret)
      require_value "$#" image_pull_secret; IMAGE_PULL_SECRET="$2"; IMAGE_PULL_SECRET_EXPLICIT=1; shift 2 ;;
    --namespace)
      require_value "$#" namespace; NAMESPACE="$2"; shift 2 ;;
    --storage-class)
      require_value "$#" storage_class; STORAGE_CLASS="$2"; shift 2 ;;
    --storage-size)
      require_value "$#" storage_size; STORAGE_SIZE="$2"; shift 2 ;;
    --worker-data-claim)
      require_value "$#" worker_data_claim; WORKER_DATA_CLAIM="$2"; shift 2 ;;
    --proxy-enabled)
      PROXY_ENABLED=1; shift ;;
    --proxy-disabled)
      PROXY_ENABLED=0; shift ;;
    --ingress-enabled)
      INGRESS_ENABLED=1; shift ;;
    --direct-enabled)
      DIRECT_ENABLED=1; shift ;;
    --ingress-class)
      require_value "$#" ingress_class; INGRESS_CLASS="$2"; shift 2 ;;
    --public-host)
      require_value "$#" public_host; PUBLIC_HOST="$2"; shift 2 ;;
    --tls-secret)
      require_value "$#" tls_secret; TLS_SECRET="$2"; shift 2 ;;
    --public-endpoint)
      require_value "$#" public_endpoint; PUBLIC_ENDPOINT="$2"; shift 2 ;;
    --output-dir)
      require_value "$#" output_dir; OUTPUT_DIR="$2"; shift 2 ;;
    --verify-cluster)
      VERIFY_CLUSTER=1; shift ;;
    --detect-storage-class)
      DETECT_STORAGE_CLASS=1; shift ;;
    -h|--help)
      usage; exit 0 ;;
    *)
      fail unknown_argument 2 ;;
  esac
done

case "$PLATFORM_URL" in
  https://*) ;;
  *) fail invalid_platform_url 2 ;;
esac

# 不可变镜像：引用必须带 digest，且与 --image-digest 完全一致。
case "$IMAGE_REFERENCE" in
  *@sha256:*) ;;
  *) fail image_reference_digest_mismatch 2 ;;
esac
if ! [[ "$IMAGE_DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]] \
  || [ "sha256:${IMAGE_REFERENCE##*@sha256:}" != "$IMAGE_DIGEST" ]; then
  fail image_reference_digest_mismatch 2
fi
case "$WORKER_IMAGE_REFERENCE" in
  *@sha256:*) ;;
  *) fail invalid_worker_image_reference 2 ;;
esac
if ! [[ "$WORKER_IMAGE_DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]] \
  || [ "sha256:${WORKER_IMAGE_REFERENCE##*@sha256:}" != "$WORKER_IMAGE_DIGEST" ]; then
  fail worker_image_reference_digest_mismatch 2
fi

if ! [[ "$NAMESPACE" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$ ]] || [ "${#NAMESPACE}" -gt 63 ]; then
  fail invalid_namespace 2
fi
if ! [[ "$IMAGE_PULL_SECRET" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$ ]] || [ "${#IMAGE_PULL_SECRET}" -gt 63 ]; then
  fail invalid_image_pull_secret 2
fi
if [ -n "$STORAGE_CLASS" ] && ! [[ "$STORAGE_CLASS" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ ]]; then
  fail invalid_storage_class 2
fi
if ! [[ "$STORAGE_SIZE" =~ ^[1-9][0-9]*(Mi|Gi|Ti)$ ]]; then
  fail invalid_storage_size 2
fi
for value in "$COMPANY_REF" "$HA_GROUP_REF" "$INSTALLATION_ID"; do
  if ! [[ "$value" =~ ^[A-Za-z0-9][A-Za-z0-9._:/-]*$ ]]; then
    fail invalid_platform_reference 2
  fi
done
if ! [[ "$HA_GROUP_REF" =~ ^[a-f0-9]{32}$ ]]; then
  fail invalid_ha_group_ref 2
fi
case "$ROLE" in
  leader|standby) ;;
  *) fail invalid_gateway_role 2 ;;
esac

if [ "$PROXY_ENABLED" -eq 0 ] && [ "$INGRESS_ENABLED" -eq 0 ] && [ "$DIRECT_ENABLED" -eq 0 ]; then
  fail gateway_exposure_required 2
fi
if [ "$INGRESS_ENABLED" -eq 1 ]; then
  if [ -z "$INGRESS_CLASS" ] || [ -z "$PUBLIC_HOST" ]; then
    fail gateway_ingress_fields_required 2
  fi
  if ! [[ "$INGRESS_CLASS" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ ]]; then
    fail invalid_ingress_class 2
  fi
  if ! [[ "$PUBLIC_HOST" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])$ ]] \
    || [[ "$PUBLIC_HOST" != *.* ]] \
    || [[ "$PUBLIC_HOST" == *..* ]]; then
    fail invalid_public_host 2
  fi
  PUBLIC_ENDPOINT="https://${PUBLIC_HOST}"
elif [ -n "$PUBLIC_HOST" ]; then
  fail public_host_requires_ingress 2
fi
SERVICE_TYPE="ClusterIP"
if [ "$DIRECT_ENABLED" -eq 1 ]; then
  SERVICE_TYPE="NodePort"
fi
if [ "$DIRECT_ENABLED" -eq 1 ] && [ -z "$PUBLIC_ENDPOINT" ]; then
  fail direct_public_endpoint_required 2
fi
if [ "$PROXY_ENABLED" -eq 1 ] && [ -z "$PUBLIC_ENDPOINT" ]; then
  PUBLIC_ENDPOINT="http://${GATEWAY_SERVICE}.${NAMESPACE}.svc:${PORT}"
fi

if [ -z "$WORKER_DATA_CLAIM" ]; then
  WORKER_DATA_CLAIM="humanthread-worker-data-${HA_GROUP_REF}"
fi
if ! [[ "$WORKER_DATA_CLAIM" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$ ]] || [ "${#WORKER_DATA_CLAIM}" -gt 63 ]; then
  fail invalid_worker_data_claim 2
fi

if [ -z "$OUTPUT_DIR" ]; then
  OUTPUT_DIR="${PWD}/humanthread-gateway-manifests"
fi
case "$OUTPUT_DIR" in
  /*) ;;
  *) OUTPUT_DIR="${PWD}/${OUTPUT_DIR}" ;;
esac
case "$OUTPUT_DIR" in
  *..*) fail invalid_output_dir 2 ;;
esac

# 一次性 token：只从 stdin 读取，绝不进入 argv/env/日志。
if [ -t 0 ]; then
  fail binding_token_required_on_stdin 2
fi
BINDING_TOKEN=""
IFS= read -r BINDING_TOKEN || true
BINDING_TOKEN="${BINDING_TOKEN%$'\r'}"
if [ -z "$BINDING_TOKEN" ]; then
  fail binding_token_missing 2
fi
if [ "${#BINDING_TOKEN}" -lt 16 ] || [ "${#BINDING_TOKEN}" -gt 4096 ] \
  || ! [[ "$BINDING_TOKEN" =~ ^[A-Za-z0-9._~+/=-]+$ ]]; then
  fail binding_token_invalid 2
fi

# 纵深防御：即使调用方误把绑定码塞进某个参数值，也在渲染清单前 fail closed。
if [ -n "$ORIGINAL_ARGUMENT_TEXT" ] && [[ "$ORIGINAL_ARGUMENT_TEXT" == *"$BINDING_TOKEN"* ]]; then
  fail binding_token_in_arguments 2
fi

if [ -z "$STORAGE_CLASS" ] && [ "$DETECT_STORAGE_CLASS" -eq 1 ]; then
  # 只读探测集群默认 StorageClass；离线渲染或没有 kubectl 时退化为警告，绝不 apply。
  if command -v kubectl >/dev/null 2>&1; then
    DETECTED_STORAGE_CLASS="$(kubectl get storageclass -o jsonpath='{range .items[?(@.metadata.annotations.storageclass\.kubernetes\.io/is-default-class=="true")]}{.metadata.name}{"\n"}{end}' 2>/dev/null | head -n 1 || true)"
    if [ -n "$DETECTED_STORAGE_CLASS" ]; then
      STORAGE_CLASS="$DETECTED_STORAGE_CLASS"
      printf 'storage_class_default=%s\n' "$STORAGE_CLASS"
    fi
  fi
fi
if [ -z "$STORAGE_CLASS" ]; then
  printf 'warning: storage_class_unresolved: 未指定 --storage-class 且未检测到集群默认 StorageClass；PVC 可能保持 Pending。请让集群管理员设置默认 StorageClass，或重新生成时传 --storage-class。\n' >&2
fi

if ! command -v base64 >/dev/null 2>&1; then
  fail missing_dependency_base64 2
fi
TOKEN_BASE64="$(printf '%s' "$BINDING_TOKEN" | base64 | tr -d '\n')"
BINDING_SECRET="humanthread-gateway-binding-${HA_GROUP_REF}"
GATEWAY_DATA_CLAIM="humanthread-gateway-data-${HA_GROUP_REF}"
GATEWAY_LOGS_CLAIM="humanthread-gateway-logs-${HA_GROUP_REF}"

if [ "$VERIFY_CLUSTER" -eq 1 ] && ! command -v kubectl >/dev/null 2>&1; then
  fail missing_dependency_kubectl 2
fi

STAGING_DIR="$(mktemp -d "${TMPDIR:-/tmp}/humanthread-gateway-k8s.XXXXXX")"
cleanup() {
  rm -rf "$STAGING_DIR"
}
trap cleanup EXIT
umask 077

render_manifests() {
  cat > "${STAGING_DIR}/00-namespace.yaml" <<EOF
apiVersion: v1
kind: Namespace
metadata:
  name: ${NAMESPACE}
  labels:
    app.kubernetes.io/name: humanthread-local-gateway
EOF
  chmod 0644 "${STAGING_DIR}/00-namespace.yaml"

  cat > "${STAGING_DIR}/01-rbac.yaml" <<EOF
apiVersion: v1
kind: ServiceAccount
metadata:
  name: humanthread-gateway
  namespace: ${NAMESPACE}
automountServiceAccountToken: true
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: humanthread-gateway-worker-manager
  namespace: ${NAMESPACE}
rules:
  - apiGroups: ["apps"]
    resources: ["deployments"]
    verbs: ["get", "list", "watch", "create", "patch", "update", "delete"]
  - apiGroups: [""]
    resources: ["persistentvolumeclaims"]
    verbs: ["get", "list", "watch", "create"]
  - apiGroups: [""]
    resources: ["secrets"]
    verbs: ["get", "list", "watch", "create", "patch", "update", "delete"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: humanthread-gateway-worker-manager
  namespace: ${NAMESPACE}
subjects:
  - kind: ServiceAccount
    name: humanthread-gateway
    namespace: ${NAMESPACE}
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: humanthread-gateway-worker-manager
EOF
  chmod 0644 "${STAGING_DIR}/01-rbac.yaml"

  cat > "${STAGING_DIR}/02-configmap.yaml" <<EOF
apiVersion: v1
kind: ConfigMap
metadata:
  name: ${SETTINGS_CONFIGMAP}
  namespace: ${NAMESPACE}
  labels:
    app.kubernetes.io/name: humanthread-local-gateway
data:
  HUMANTHREAD_GATEWAY_PLATFORM_URL: "${PLATFORM_URL}"
  HUMANTHREAD_GATEWAY_PUBLIC_ENDPOINT: "${PUBLIC_ENDPOINT}"
  HUMANTHREAD_GATEWAY_COMPANY_REF: "${COMPANY_REF}"
  HUMANTHREAD_GATEWAY_HA_GROUP_REF: "${HA_GROUP_REF}"
  HUMANTHREAD_GATEWAY_BINDING_TOKEN_REF: "stdin"
  HUMANTHREAD_GATEWAY_BINDING_TOKEN_FILE: /run/humanthread-gateway-input/binding-token
  HUMANTHREAD_GATEWAY_INSTALLATION_ID: "${INSTALLATION_ID}"
  HUMANTHREAD_GATEWAY_ROLE: "${ROLE}"
  HUMANTHREAD_GATEWAY_IMAGE_DIGEST: "${IMAGE_DIGEST}"
  HUMANTHREAD_GATEWAY_DATA_DIR: /var/lib/humanthread-gateway
  HUMANTHREAD_GATEWAY_LOGS_DIR: /logs
  # 自管操作（重启 / 网关自身升级）按这两个变量定位目标；缺省会回落到
  # humanthread-local-gateway，而本清单实际部署名由 --gateway-service 决定。
  POD_NAMESPACE: "${NAMESPACE}"
  HUMANTHREAD_GATEWAY_DEPLOYMENT: "${GATEWAY_SERVICE}"
  HUMANTHREAD_GATEWAY_HOST: 0.0.0.0
  HUMANTHREAD_GATEWAY_PORT: "${PORT}"
  HUMANTHREAD_GATEWAY_WORKER_RUNTIME: kubernetes
  HUMANTHREAD_GATEWAY_WORKER_IMAGE: "${WORKER_IMAGE_REFERENCE}"
  HUMANTHREAD_GATEWAY_WORKER_DATA_ROOT: /data
  HUMANTHREAD_GATEWAY_WORKER_KUBERNETES_NAMESPACE: "${NAMESPACE}"
  HUMANTHREAD_GATEWAY_WORKER_DATA_CLAIM: "${WORKER_DATA_CLAIM}"
  # Worker 作为日志生产者需要可写挂载 /logs；与网关只读索引共用同一份卷。
  HUMANTHREAD_GATEWAY_WORKER_LOGS_CLAIM: "${GATEWAY_LOGS_CLAIM}"
  HUMANTHREAD_GATEWAY_LOGS_SPOOL_DIR: /data/logs-spool
  HUMANTHREAD_GATEWAY_WORKER_IMAGE_PULL_SECRET: "${IMAGE_PULL_SECRET}"
  HUMANTHREAD_GATEWAY_WORKER_GATEWAY_ENDPOINT: "http://${GATEWAY_SERVICE}.${NAMESPACE}.svc:${PORT}"
EOF
  chmod 0644 "${STAGING_DIR}/02-configmap.yaml"

  cat > "${STAGING_DIR}/03-secret.yaml" <<EOF
apiVersion: v1
kind: Secret
metadata:
  name: ${BINDING_SECRET}
  namespace: ${NAMESPACE}
  labels:
    app.kubernetes.io/name: humanthread-local-gateway
type: Opaque
data:
  binding-token: ${TOKEN_BASE64}
EOF
  chmod 0600 "${STAGING_DIR}/03-secret.yaml"

  {
    cat <<EOF
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: ${GATEWAY_DATA_CLAIM}
  namespace: ${NAMESPACE}
spec:
  accessModes: [ReadWriteOnce]
EOF
    if [ -n "$STORAGE_CLASS" ]; then
      printf '  storageClassName: %s\n' "$STORAGE_CLASS"
    fi
    cat <<EOF
  resources:
    requests:
      storage: ${STORAGE_SIZE}
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: ${WORKER_DATA_CLAIM}
  namespace: ${NAMESPACE}
spec:
  accessModes: [ReadWriteMany]
EOF
    if [ -n "$STORAGE_CLASS" ]; then
      printf '  storageClassName: %s\n' "$STORAGE_CLASS"
    fi
    cat <<EOF
  resources:
    requests:
      storage: ${STORAGE_SIZE}
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: ${GATEWAY_LOGS_CLAIM}
  namespace: ${NAMESPACE}
spec:
  accessModes: [ReadWriteOnce]
EOF
    if [ -n "$STORAGE_CLASS" ]; then
      printf '  storageClassName: %s\n' "$STORAGE_CLASS"
    fi
    cat <<EOF
  resources:
    requests:
      storage: ${STORAGE_SIZE}
EOF
  } > "${STAGING_DIR}/04-pvc.yaml"
  chmod 0644 "${STAGING_DIR}/04-pvc.yaml"

  cat > "${STAGING_DIR}/05-deployment.yaml" <<EOF
apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${GATEWAY_SERVICE}
  namespace: ${NAMESPACE}
  labels:
    app.kubernetes.io/name: humanthread-local-gateway
spec:
  replicas: 1
  strategy:
    type: Recreate
  selector:
    matchLabels:
      app.kubernetes.io/name: humanthread-local-gateway
  template:
    metadata:
      labels:
        app.kubernetes.io/name: humanthread-local-gateway
    spec:
      serviceAccountName: humanthread-gateway
      automountServiceAccountToken: true
      imagePullSecrets:
        - name: ${IMAGE_PULL_SECRET}
      securityContext:
        runAsNonRoot: true
        runAsUser: 1001
        runAsGroup: 1001
        fsGroup: 1001
        seccompProfile: { type: RuntimeDefault }
      containers:
        - name: gateway
          image: "${IMAGE_REFERENCE}"
          imagePullPolicy: IfNotPresent
          envFrom:
            - configMapRef: { name: ${SETTINGS_CONFIGMAP} }
          env:
            # 一次性 token 只经只读 Secret 挂载交付，绝不作为容器环境变量注入。
            - name: NODE_EXTRA_CA_CERTS
              value: /var/run/secrets/kubernetes.io/serviceaccount/ca.crt
          ports:
            - name: http
              containerPort: ${PORT}
          readinessProbe:
            httpGet: { path: /ready, port: http }
            initialDelaySeconds: 10
            periodSeconds: 10
          livenessProbe:
            httpGet: { path: /health, port: http }
            initialDelaySeconds: 20
            periodSeconds: 20
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities: { drop: ["ALL"] }
          resources:
            requests: { cpu: 100m, memory: 128Mi }
            limits: { cpu: "1", memory: 768Mi }
          volumeMounts:
            - name: gateway-data
              mountPath: /var/lib/humanthread-gateway
            - name: worker-data
              mountPath: /data
            - name: gateway-logs
              mountPath: /logs
            - name: binding-token-directory
              mountPath: /run/humanthread-gateway-input/binding-token
              subPath: binding-token
              readOnly: true
            - name: tmp
              mountPath: /tmp
      volumes:
        - name: gateway-data
          persistentVolumeClaim: { claimName: ${GATEWAY_DATA_CLAIM} }
        - name: worker-data
          persistentVolumeClaim: { claimName: ${WORKER_DATA_CLAIM} }
        - name: gateway-logs
          persistentVolumeClaim: { claimName: ${GATEWAY_LOGS_CLAIM} }
        - name: binding-token-directory
          secret: { secretName: ${BINDING_SECRET} }
        - name: tmp
          emptyDir: { sizeLimit: 64Mi }
EOF
  chmod 0644 "${STAGING_DIR}/05-deployment.yaml"

  cat > "${STAGING_DIR}/06-service.yaml" <<EOF
apiVersion: v1
kind: Service
metadata:
  name: ${GATEWAY_SERVICE}
  namespace: ${NAMESPACE}
spec:
  type: ${SERVICE_TYPE}
  selector:
    app.kubernetes.io/name: humanthread-local-gateway
  ports:
    - name: http
      port: ${PORT}
      targetPort: http
EOF
  chmod 0644 "${STAGING_DIR}/06-service.yaml"

  if [ "$INGRESS_ENABLED" -eq 1 ]; then
  cat > "${STAGING_DIR}/07-ingress.yaml" <<EOF
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
    name: ${GATEWAY_SERVICE}
    namespace: ${NAMESPACE}
    labels:
      app.kubernetes.io/name: humanthread-local-gateway
    annotations:
      nginx.ingress.kubernetes.io/proxy-read-timeout: "900"
      nginx.ingress.kubernetes.io/proxy-send-timeout: "900"
spec:
    ingressClassName: ${INGRESS_CLASS}
    rules:
      - host: ${PUBLIC_HOST}
        http:
          paths:
            - path: /
              pathType: Prefix
              backend:
                service:
                  name: ${GATEWAY_SERVICE}
                  port:
                    name: http
EOF
    chmod 0644 "${STAGING_DIR}/07-ingress.yaml"
  else
    rm -f "${STAGING_DIR}/07-ingress.yaml"
  fi

  cat > "${STAGING_DIR}/kustomization.yaml" <<EOF
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
namespace: ${NAMESPACE}
resources:
  - 00-namespace.yaml
  - 01-rbac.yaml
  - 02-configmap.yaml
  - 03-secret.yaml
  - 04-pvc.yaml
  - 05-deployment.yaml
  - 06-service.yaml
EOF
  if [ "$INGRESS_ENABLED" -eq 1 ]; then
    printf '  - 07-ingress.yaml\n' >> "${STAGING_DIR}/kustomization.yaml"
  fi
  chmod 0644 "${STAGING_DIR}/kustomization.yaml"
}
render_manifests

# 回读生成的 ConfigMap/Secret；读不到或内容不一致即 fail closed（exit 3）。
read_back_generated_manifests() {
  local configmap="${STAGING_DIR}/02-configmap.yaml"
  local secret="${STAGING_DIR}/03-secret.yaml"
  if [ ! -r "$configmap" ] || [ ! -r "$secret" ]; then
    fail gateway_manifest_readback_failed 3
  fi
  if ! grep -Fq "HUMANTHREAD_GATEWAY_HA_GROUP_REF: \"${HA_GROUP_REF}\"" "$configmap" \
    || ! grep -Fq "HUMANTHREAD_GATEWAY_INSTALLATION_ID: \"${INSTALLATION_ID}\"" "$configmap" \
    || ! grep -Fq "HUMANTHREAD_GATEWAY_PUBLIC_ENDPOINT: \"${PUBLIC_ENDPOINT}\"" "$configmap"; then
    fail gateway_configmap_readback_failed 3
  fi
  if ! grep -Fq "binding-token: ${TOKEN_BASE64}" "$secret" \
    || ! grep -Fq "name: ${BINDING_SECRET}" "$secret"; then
    fail gateway_secret_readback_failed 3
  fi
}
read_back_generated_manifests

# 可选的只读集群回读：仅 kubectl get，绝不改动集群；失败即 fail closed（exit 3）。
verify_cluster_readback() {
  if [ "$VERIFY_CLUSTER" -ne 1 ]; then
    return 0
  fi
  local readback
  if ! readback="$(kubectl get configmap "$SETTINGS_CONFIGMAP" --namespace "$NAMESPACE" -o jsonpath='{.data.HUMANTHREAD_GATEWAY_HA_GROUP_REF}' 2>/dev/null)"; then
    fail gateway_configmap_readback_failed 3
  fi
  if [ "$readback" != "$HA_GROUP_REF" ]; then
    fail gateway_configmap_readback_failed 3
  fi
  if ! readback="$(kubectl get configmap "$SETTINGS_CONFIGMAP" --namespace "$NAMESPACE" -o jsonpath='{.data.HUMANTHREAD_GATEWAY_INSTALLATION_ID}' 2>/dev/null)"; then
    fail gateway_configmap_readback_failed 3
  fi
  if [ "$readback" != "$INSTALLATION_ID" ]; then
    fail gateway_configmap_readback_failed 3
  fi
  if ! readback="$(kubectl get configmap "$SETTINGS_CONFIGMAP" --namespace "$NAMESPACE" -o jsonpath='{.data.HUMANTHREAD_GATEWAY_PUBLIC_ENDPOINT}' 2>/dev/null)"; then
    fail gateway_configmap_readback_failed 3
  fi
  if [ "$readback" != "$PUBLIC_ENDPOINT" ]; then
    fail gateway_configmap_readback_failed 3
  fi
  if ! readback="$(kubectl get secret "$BINDING_SECRET" --namespace "$NAMESPACE" -o jsonpath='{.data.binding-token}' 2>/dev/null)"; then
    fail gateway_secret_readback_failed 3
  fi
  if [ "$readback" != "$TOKEN_BASE64" ]; then
    fail gateway_secret_readback_failed 3
  fi
}
verify_cluster_readback

publish_manifests() {
  mkdir -p "$OUTPUT_DIR"
  for file in \
    00-namespace.yaml \
    01-rbac.yaml \
    02-configmap.yaml \
    03-secret.yaml \
    04-pvc.yaml \
    05-deployment.yaml \
    06-service.yaml \
    kustomization.yaml; do
    case "$file" in
      03-secret.yaml) install -m 0600 "${STAGING_DIR}/${file}" "${OUTPUT_DIR}/${file}" ;;
      *) install -m 0644 "${STAGING_DIR}/${file}" "${OUTPUT_DIR}/${file}" ;;
    esac
  done
  if [ "$INGRESS_ENABLED" -eq 1 ]; then
    install -m 0644 "${STAGING_DIR}/07-ingress.yaml" "${OUTPUT_DIR}/07-ingress.yaml"
  fi
}
publish_manifests

printf 'humanthread_gateway_kubernetes_manifests_rendered output_dir=%s namespace=%s\n' "$OUTPUT_DIR" "$NAMESPACE"
printf 'next: kubectl %s -k %s\n' apply "$OUTPUT_DIR"
printf 'note: the one-time binding token is consumed after registration; remove Secret %s in namespace %s once the node is online.\n' "$BINDING_SECRET" "$NAMESPACE"
printf 'note: this installer only renders manifests and never applies them; review then apply manually.\n'
if [ "$IMAGE_PULL_SECRET_EXPLICIT" -eq 0 ]; then
  printf 'note: imagePullSecret defaults to %s; pass --image-pull-secret if your registry secret differs.\n' "$IMAGE_PULL_SECRET"
fi
