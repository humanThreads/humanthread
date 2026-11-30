#!/usr/bin/env bash
# HumanThread 本地网关：Linux 原生 systemd 安装器（HT100146）。
#
# 设计约束（见《本地网关 Web 重设计与 Worker 基础镜像挂载架构》§8.3/§8.4）：
#   * 原生 systemd 运行 Node.js 进程，不依赖 docker.sock / docker run / docker load；
#   * 发布物由 --release-bundle（tar.gz）+ --release-digest（sha256）固定，
#     先校验摘要/签名/包结构，再改动宿主（install 前 fail closed）；
#   * 一次性绑定 token 只从标准输入读取，落 0600 只读路径，绝不进入 argv/env/日志；
#   * 8 步引导就绪门禁（onboard-gate.mjs）未通过时不允许 enable/start 服务；
#   * 服务用户 humanthread-gateway，数据目录 0700，配置目录 0700、env 文件 0600。
#
# 用法：
#   read -rsp '请粘贴一次性绑定码: ' HT_BINDING_TOKEN; echo
#   printf '%s\n' "$HT_BINDING_TOKEN" | sudo bash install.sh --binding-token-stdin \
#     --platform-url https://platform.example.com \
#     --company-ref <company-ref> --ha-group-ref <ha-group-ref> \
#     --installation-id <installation-id> \
#     --role leader|standby \
#     --release-bundle /path/humanthread-gateway-X.Y.Z.tar.gz \
#     --release-digest sha256:<64-hex> \
#     --probes /path/probes.json \
#     [--signature-required --signature-file /path/bundle.sig [--signature-key cosign.pub]] \
#     [--public-endpoint https://gateway.example.com] [--port 43180] \
#     [--dry-run] [--prefix <host-root-prefix-for-testing>]
#
# 退出码：2 = 参数/依赖/发布物校验失败（宿主未被改动）；3 = gateway_not_ready；
#         4 = 服务启动后未处于 active。--dry-run 只校验并打印计划，不改动宿主。
#
# 注意：真实 systemd/cosign/notation 行为需在目标 Linux 机器上验证（见 install/README.md）。

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

PLATFORM_URL=""
COMPANY_REF=""
HA_GROUP_REF=""
BINDING_TOKEN_STDIN=0
INSTALLATION_ID=""
ROLE=""
PUBLIC_ENDPOINT=""
RELEASE_BUNDLE=""
RELEASE_DIGEST=""
SIGNATURE_FILE=""
SIGNATURE_KEY=""
SIGNATURE_IDENTITY=""
SIGNATURE_ISSUER=""
SIGNATURE_REQUIRED=0
PROBES_FILE=""
PREFIX=""
PORT="43180"
DRY_RUN=0
BINDING_TOKEN=""

SERVICE_USER="humanthread-gateway"
SERVICE_GROUP="humanthread-gateway"
SERVICE_NAME="humanthread-gateway.service"

usage() {
  cat <<'USAGE'
HumanThread 本地网关 Linux 原生安装器。

把一次性绑定 token 通过标准输入提供（不要放进命令行）：

  read -rsp '请粘贴一次性绑定码: ' HT_BINDING_TOKEN; echo
  printf '%s\n' "$HT_BINDING_TOKEN" | sudo bash install.sh --binding-token-stdin \
    --platform-url https://platform.example.com \
    --company-ref <ref> --ha-group-ref <ref> \
    --installation-id <id> --role leader \
    --release-bundle humanthread-gateway-X.Y.Z.tar.gz \
    --release-digest sha256:<64-hex> \
    --probes probes.json

一次性绑定码只经标准输入传递，绝不进入命令行参数、进程列表或 shell 历史。
`--binding-token-ref` 已废弃并会被拒绝（防止旧命令把绑定码写进 argv）。

可选参数：
  --signature-required            要求校验发布物签名（找不到 cosign/notation 时 fail closed）
  --signature-file <sig>          签名文件（cosign verify-blob / notation 使用）
  --signature-key <pub>           cosign 公钥
  --signature-identity <id>       cosign keyless 证书身份
  --signature-issuer <issuer>     cosign keyless OIDC issuer
  --public-endpoint <url>         对外访问入口（非 loopback）
  --port <port>                   监听端口（默认 43180）
  --dry-run                       只做依赖/摘要/签名/门禁校验并打印安装计划，不改动宿主
  --prefix <dir>                  仅用于离线演练/测试的宿主根前缀（默认 /）
  -h, --help                      显示本帮助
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
    --public-endpoint)
      require_value "$#" public_endpoint; PUBLIC_ENDPOINT="$2"; shift 2 ;;
    --release-bundle)
      require_value "$#" release_bundle; RELEASE_BUNDLE="$2"; shift 2 ;;
    --release-digest)
      require_value "$#" release_digest; RELEASE_DIGEST="$2"; shift 2 ;;
    --signature-file)
      require_value "$#" signature_file; SIGNATURE_FILE="$2"; shift 2 ;;
    --signature-key)
      require_value "$#" signature_key; SIGNATURE_KEY="$2"; shift 2 ;;
    --signature-identity)
      require_value "$#" signature_identity; SIGNATURE_IDENTITY="$2"; shift 2 ;;
    --signature-issuer)
      require_value "$#" signature_issuer; SIGNATURE_ISSUER="$2"; shift 2 ;;
    --signature-required)
      SIGNATURE_REQUIRED=1; shift ;;
    --probes)
      require_value "$#" probes; PROBES_FILE="$2"; shift 2 ;;
    --prefix)
      require_value "$#" prefix; PREFIX="$2"; shift 2 ;;
    --port)
      require_value "$#" port; PORT="$2"; shift 2 ;;
    --dry-run)
      DRY_RUN=1; shift ;;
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

for value in "$COMPANY_REF" "$HA_GROUP_REF" "$INSTALLATION_ID"; do
  if ! [[ "$value" =~ ^[A-Za-z0-9][A-Za-z0-9._:/-]*$ ]]; then
    fail invalid_platform_reference 2
  fi
done

case "$ROLE" in
  leader|standby) ;;
  *) fail invalid_gateway_role 2 ;;
esac

if [ -n "$PUBLIC_ENDPOINT" ]; then
  if ! [[ "$PUBLIC_ENDPOINT" =~ ^https?://[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?(:[0-9]+)?$ ]] \
    || [[ "$PUBLIC_ENDPOINT" == *localhost* ]] \
    || [[ "$PUBLIC_ENDPOINT" == *127.0.0.1* ]] \
    || [[ "$PUBLIC_ENDPOINT" == *"[::1]"* ]]; then
    fail invalid_public_endpoint 2
  fi
fi

if [ -n "$PREFIX" ]; then
  PREFIX="${PREFIX%/}"
  case "$PREFIX" in
    /*) ;;
    *) fail invalid_prefix 2 ;;
  esac
  case "$PREFIX" in
    *..*) fail invalid_prefix 2 ;;
  esac
fi

if ! [[ "$PORT" =~ ^[0-9]+$ ]] || [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
  fail invalid_gateway_port 2
fi

# 一次性 token：只从 stdin 读取，绝不进入 argv/env/日志。
read_binding_token() {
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
}
read_binding_token

# 纵深防御：即使调用方误把绑定码塞进某个参数值，也在改动宿主前 fail closed。
if [ -n "$ORIGINAL_ARGUMENT_TEXT" ] && [[ "$ORIGINAL_ARGUMENT_TEXT" == *"$BINDING_TOKEN"* ]]; then
  fail binding_token_in_arguments 2
fi

if [ -z "$RELEASE_BUNDLE" ]; then
  fail missing_release_bundle 2
fi
if [ ! -f "$RELEASE_BUNDLE" ]; then
  fail release_bundle_not_found 2
fi
if [[ "$RELEASE_DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  :
else
  fail invalid_release_digest 2
fi
if [ -z "$PROBES_FILE" ]; then
  fail missing_probe_results 2
fi
if [ ! -f "$PROBES_FILE" ]; then
  fail probe_results_not_found 2
fi

CONFIG_DIR="${PREFIX}/etc/humanthread-gateway"
DATA_DIR="${PREFIX}/var/lib/humanthread-gateway"
# Worker 共享数据根与集中历史日志根：systemd 原生部署同样按 /data、/logs 合同落盘。
DATA_ROOT="${PREFIX}/data"
LOGS_DIR="${PREFIX}/logs"
OPT_ROOT="${PREFIX}/opt/humanthread-gateway"
RELEASES_DIR="${OPT_ROOT}/releases"
RELEASE_DIR="${RELEASES_DIR}/${RELEASE_DIGEST#sha256:}"
CURRENT_LINK="${OPT_ROOT}/current"
RUN_INPUT_DIR="${PREFIX}/run/humanthread-gateway-input"
TOKEN_FILE="${RUN_INPUT_DIR}/binding-token"
ENV_FILE="${CONFIG_DIR}/gateway.env"
UNIT_FILE="${PREFIX}/etc/systemd/system/${SERVICE_NAME}"
ONBOARD_GATE="${SCRIPT_DIR}/onboard-gate.mjs"

if [ -e "$RELEASE_DIR" ]; then
  fail release_already_installed 2
fi

STAGING_DIR="$(mktemp -d "${TMPDIR:-/tmp}/humanthread-gateway-install.XXXXXX")"
cleanup() {
  rm -rf "$STAGING_DIR"
}
trap cleanup EXIT

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    return 1
  fi
}

# 1) 摘要校验：必须在任何宿主改动之前完成（fail closed，exit 2）。
if ! ACTUAL_HASH="$(sha256_of "$RELEASE_BUNDLE")"; then
  fail release_bundle_unreadable 2
fi
ACTUAL_DIGEST="sha256:${ACTUAL_HASH}"
if [ "$ACTUAL_DIGEST" != "$RELEASE_DIGEST" ]; then
  fail release_digest_mismatch 2
fi

# 2) 签名校验：配置了签名（--signature-required/--signature-file）就必须验签；
#    找不到 cosign/notation 时 fail closed，绝不静默跳过。
RELEASE_SIGNATURE_STATE="skipped"
verify_release_signature() {
  local required=0
  if [ "$SIGNATURE_REQUIRED" -eq 1 ] || [ -n "$SIGNATURE_FILE" ]; then
    required=1
  fi
  if [ "$required" -eq 0 ]; then
    RELEASE_SIGNATURE_STATE="skipped"
    return 0
  fi
  if [ -z "$SIGNATURE_FILE" ] && [ -f "${RELEASE_BUNDLE}.sig" ]; then
    SIGNATURE_FILE="${RELEASE_BUNDLE}.sig"
  fi
  if [ -z "$SIGNATURE_FILE" ] || [ ! -f "$SIGNATURE_FILE" ]; then
    fail release_signature_missing 2
  fi
  if command -v cosign >/dev/null 2>&1; then
    local verify_arguments=(verify-blob --signature "$SIGNATURE_FILE")
    if [ -n "$SIGNATURE_KEY" ]; then
      verify_arguments+=(--key "$SIGNATURE_KEY")
    fi
    if [ -n "$SIGNATURE_IDENTITY" ]; then
      verify_arguments+=(--certificate-identity "$SIGNATURE_IDENTITY")
    fi
    if [ -n "$SIGNATURE_ISSUER" ]; then
      verify_arguments+=(--certificate-oidc-issuer "$SIGNATURE_ISSUER")
    fi
    verify_arguments+=("$RELEASE_BUNDLE")
    if ! cosign "${verify_arguments[@]}" >/dev/null 2>&1; then
      fail release_signature_verification_failed 2
    fi
    RELEASE_SIGNATURE_STATE="verified:cosign"
    return 0
  fi
  if command -v notation >/dev/null 2>&1; then
    if ! notation verify "$RELEASE_BUNDLE" >/dev/null 2>&1; then
      fail release_signature_verification_failed 2
    fi
    RELEASE_SIGNATURE_STATE="verified:notation"
    return 0
  fi
  fail missing_dependency_signature_verifier 2
}
verify_release_signature

# 3) 包结构校验：tar.gz、必需入口、拒绝绝对路径与 .. 穿越。
verify_bundle_layout() {
  local listing="${STAGING_DIR}/bundle-entries.txt"
  if ! tar -tzf "$RELEASE_BUNDLE" > "$listing" 2>/dev/null; then
    fail release_bundle_unreadable 2
  fi
  if grep -Eq '(^/|(^|/)\.\.(/|$))' "$listing"; then
    fail release_bundle_layout_invalid 2
  fi
  if ! grep -Eq '(^|/)package\.json$' "$listing"; then
    fail release_bundle_layout_invalid 2
  fi
  if ! grep -Eq '(^|/)dist/index\.js$' "$listing"; then
    fail release_bundle_layout_invalid 2
  fi
}
verify_bundle_layout

# 4) 依赖检查（node 版本、tar、时钟、端口、systemd）。
check_dependencies() {
  if [ "$DRY_RUN" -ne 1 ] && [ -z "$PREFIX" ] && [ "$(id -u)" -ne 0 ]; then
    fail must_run_as_root 2
  fi
  if ! command -v tar >/dev/null 2>&1; then
    fail missing_dependency_tar 2
  fi
  if ! command -v systemctl >/dev/null 2>&1; then
    fail missing_dependency_systemd 2
  fi
  NODE_BIN="$(command -v node || true)"
  if [ -z "$NODE_BIN" ]; then
    fail missing_dependency_node 2
  fi
  NODE_VERSION="$("$NODE_BIN" --version 2>/dev/null || true)"
  case "$NODE_VERSION" in
    v24.*) ;;
    *) fail unsupported_node_version 2 ;;
  esac
  if command -v timedatectl >/dev/null 2>&1; then
    CLOCK_SYNCED="$(timedatectl show -p NTPSynchronized --value 2>/dev/null || true)"
    case "$CLOCK_SYNCED" in
      yes|true) ;;
      no|false) fail clock_not_synchronized 2 ;;
      *) printf 'clock_synchronization_unverified\n' >&2 ;;
    esac
  else
    printf 'clock_synchronization_unverified\n' >&2
  fi
  if (exec 3<>"/dev/tcp/127.0.0.1/${PORT}") 2>/dev/null; then
    fail port_unavailable 2
  fi
}
check_dependencies

# 5) 8 步引导就绪门禁：未通过时输出 gateway_not_ready 并以非零码退出，绝不 enable/start。
run_readiness_gate() {
  if [ ! -f "$ONBOARD_GATE" ]; then
    fail missing_onboard_gate 2
  fi
  local gate_stdout="${STAGING_DIR}/onboard-gate.stdout"
  local gate_stderr="${STAGING_DIR}/onboard-gate.stderr"
  GATE_VERDICT="${STAGING_DIR}/onboard-gate.json"
  if ! "$NODE_BIN" "$ONBOARD_GATE" --input "$PROBES_FILE" --output "$GATE_VERDICT" \
    > "$gate_stdout" 2> "$gate_stderr"; then
    printf 'gateway_not_ready\n' >&2
    if [ -s "$gate_stdout" ]; then
      cat "$gate_stdout" >&2
    fi
    exit 3
  fi
}
run_readiness_gate

if [ "$DRY_RUN" -eq 1 ]; then
  printf 'dry_run=true\n'
  printf 'release_bundle=%s\n' "$RELEASE_BUNDLE"
  printf 'release_digest=%s\n' "$RELEASE_DIGEST"
  printf 'release_signature=%s\n' "$RELEASE_SIGNATURE_STATE"
  printf 'release_directory=%s\n' "$RELEASE_DIR"
  printf 'service_user=%s\n' "$SERVICE_USER"
  printf 'data_directory=%s\n' "$DATA_DIR"
  printf 'config_directory=%s\n' "$CONFIG_DIR"
  printf 'systemd_unit=%s\n' "$UNIT_FILE"
  printf 'readiness_gate=gateway_ready\n'
  printf 'host_changes=none\n'
  exit 0
fi

# ---------------------------------------------------------------------------
# 以下为宿主改动阶段：所有校验（摘要/签名/依赖/门禁）均已通过。
# ---------------------------------------------------------------------------

create_service_account() {
  if ! getent group "$SERVICE_GROUP" >/dev/null 2>&1; then
    groupadd --system "$SERVICE_GROUP"
  fi
  if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
    useradd --system --gid "$SERVICE_GROUP" --home-dir "$DATA_DIR" --shell /usr/sbin/nologin "$SERVICE_USER"
  fi
}

prepare_directories() {
  mkdir -p "$CONFIG_DIR" "$DATA_DIR" "$DATA_ROOT" "$LOGS_DIR" "$RUN_INPUT_DIR" "$OPT_ROOT" "$RELEASES_DIR" "$(dirname "$UNIT_FILE")"
  chmod 0700 "$CONFIG_DIR"
  chmod 0700 "$DATA_DIR"
  chmod 0750 "$DATA_ROOT" "$LOGS_DIR"
  chmod 0700 "$RUN_INPUT_DIR"
  chmod 0755 "$OPT_ROOT" "$RELEASES_DIR"
  chown "$SERVICE_USER:$SERVICE_GROUP" "$DATA_DIR" "$DATA_ROOT" "$LOGS_DIR" "$RUN_INPUT_DIR"
}

install_release() {
  local extract_dir="${STAGING_DIR}/release"
  mkdir -p "$extract_dir"
  if ! tar -xzf "$RELEASE_BUNDLE" -C "$extract_dir" 2>/dev/null; then
    fail release_bundle_unreadable 2
  fi
  if [ ! -f "${extract_dir}/dist/index.js" ] || [ -L "${extract_dir}/dist/index.js" ]; then
    fail release_bundle_layout_invalid 2
  fi
  mv "$extract_dir" "$RELEASE_DIR"
  chmod 0755 "$RELEASE_DIR"
  printf '%s\n' "$RELEASE_DIGEST" > "${OPT_ROOT}/active-digest.tmp"
  chmod 0644 "${OPT_ROOT}/active-digest.tmp"
  mv "${OPT_ROOT}/active-digest.tmp" "${OPT_ROOT}/active-digest"
  ln -sfn "releases/${RELEASE_DIGEST#sha256:}" "$CURRENT_LINK"
}

write_environment_file() {
  local temporary="${ENV_FILE}.tmp"
  {
    cat <<EOF
HUMANTHREAD_GATEWAY_PLATFORM_URL=${PLATFORM_URL}
HUMANTHREAD_GATEWAY_COMPANY_REF=${COMPANY_REF}
HUMANTHREAD_GATEWAY_HA_GROUP_REF=${HA_GROUP_REF}
HUMANTHREAD_GATEWAY_BINDING_TOKEN_REF=stdin
HUMANTHREAD_GATEWAY_BINDING_TOKEN_FILE=${TOKEN_FILE}
HUMANTHREAD_GATEWAY_INSTALLATION_ID=${INSTALLATION_ID}
HUMANTHREAD_GATEWAY_ROLE=${ROLE}
HUMANTHREAD_GATEWAY_IMAGE_DIGEST=${RELEASE_DIGEST}
HUMANTHREAD_GATEWAY_RELEASE_DIGEST=${RELEASE_DIGEST}
HUMANTHREAD_GATEWAY_DATA_DIR=${DATA_DIR}
HUMANTHREAD_GATEWAY_LOGS_DIR=${LOGS_DIR}
HUMANTHREAD_GATEWAY_WORKER_DATA_ROOT=${DATA_ROOT}
HUMANTHREAD_GATEWAY_HOST=0.0.0.0
HUMANTHREAD_GATEWAY_PORT=${PORT}
EOF
    if [ -n "$PUBLIC_ENDPOINT" ]; then
      printf 'HUMANTHREAD_GATEWAY_PUBLIC_ENDPOINT=%s\n' "$PUBLIC_ENDPOINT"
    fi
  } > "$temporary"
  chmod 0600 "$temporary"
  chown root:root "$temporary"
  mv "$temporary" "$ENV_FILE"
}

write_binding_token() {
  # token 从 stdin 读入后只在内存中，落 0600 只读路径；网关注册成功后自行删除
  # （见 src/onboarding/token-delivery.ts 的 removeTokenFile）。
  local temporary="${TOKEN_FILE}.tmp"
  printf '%s\n' "$BINDING_TOKEN" > "$temporary"
  chmod 0600 "$temporary"
  chown "$SERVICE_USER:$SERVICE_GROUP" "$temporary"
  mv "$temporary" "$TOKEN_FILE"
  BINDING_TOKEN=""
}

write_systemd_unit() {
  cat > "$UNIT_FILE" <<EOF
[Unit]
Description=HumanThread company local execution gateway (native systemd)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$SERVICE_USER
Group=$SERVICE_GROUP
WorkingDirectory=$OPT_ROOT/current
EnvironmentFile=$ENV_FILE
ExecStart=$NODE_BIN $OPT_ROOT/current/dist/index.js
Restart=always
RestartSec=5
TimeoutStopSec=30
UMask=0077
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
ProtectClock=true
ProtectHostname=true
RestrictNamespaces=true
RestrictSUIDSGID=true
LockPersonality=true
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
SystemCallArchitectures=native
CapabilityBoundingSet=
AmbientCapabilities=
ReadWritePaths=$DATA_DIR $DATA_ROOT $LOGS_DIR
ReadOnlyPaths=$RUN_INPUT_DIR

[Install]
WantedBy=multi-user.target
EOF
  chmod 0644 "$UNIT_FILE"
}

persist_gate_verdict() {
  local onboarding_dir="${DATA_DIR}/onboarding"
  mkdir -p "$onboarding_dir"
  chmod 0700 "$onboarding_dir"
  cp "$GATE_VERDICT" "${onboarding_dir}/onboard-gate.json"
  chmod 0600 "${onboarding_dir}/onboard-gate.json"
  chown "$SERVICE_USER:$SERVICE_GROUP" "$onboarding_dir" "${onboarding_dir}/onboard-gate.json"
}

create_service_account
prepare_directories
install_release
write_environment_file
write_binding_token
write_systemd_unit
persist_gate_verdict

if command -v systemd-analyze >/dev/null 2>&1; then
  systemd-analyze verify "$UNIT_FILE" >/dev/null 2>&1 || fail invalid_systemd_unit 2
fi
systemctl daemon-reload
systemctl enable --now "$SERVICE_NAME"
if ! systemctl is-active --quiet "$SERVICE_NAME"; then
  fail gateway_service_not_active 4
fi

printf 'humanthread_gateway_linux_ready service=humanthread-gateway release=%s\n' "$RELEASE_DIGEST"
printf 'release_signature=%s\n' "$RELEASE_SIGNATURE_STATE"
if [ -n "$PUBLIC_ENDPOINT" ]; then
  printf 'Browser entry: %s\n' "$PUBLIC_ENDPOINT"
else
  printf 'Open http://127.0.0.1:%s after registration to continue setup.\n' "$PORT"
fi
