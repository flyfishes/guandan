#!/usr/bin/env bash
# =============================================================================
# 掼蛋平台 · 从本机（开发机/CI）把 Game Center 部署到一台 Debian 12 服务器
# 两种模式：
#   --mode build   服务器可访问 npm：rsync 源码 → 服务器上容器内构建（推荐）
#   --mode offline 服务器无法访问 npm：本机构建 → rsync 产物 → 服务器离线构建
# 依赖：本机可 ssh <user>@<host>；服务器已执行 provision-debian12.sh
# 用法示例：
#   bash deploy/deploy-to-debian12.sh --host 203.0.113.10 --mode build
#   bash deploy/deploy-to-debian12.sh --host 203.0.113.10 --user deploy \
#        --mode offline --port 3000 --ssh-port 22
# =============================================================================
set -euo pipefail

HOST=""; USER="deploy"; MODE="build"; APP_PORT="3000"; SSH_PORT="22"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --host) HOST="$2"; shift 2;;
    --user) USER="$2"; shift 2;;
    --mode) MODE="$2"; shift 2;;
    --port) APP_PORT="$2"; shift 2;;
    --ssh-port) SSH_PORT="$2"; shift 2;;
    *) echo "未知参数: $1" >&2; exit 1;;
  esac
done
[[ -n "$HOST" ]] || { echo "必须指定 --host <服务器IP>" >&2; exit 1; }
[[ "$MODE" == "build" || "$MODE" == "offline" ]] || { echo "--mode 只能是 build|offline" >&2; exit 1; }

REMOTE="${USER}@${HOST}"
REMOTE_DIR="/opt/guandan"
SSH="ssh -p ${SSH_PORT} -o BatchMode=yes -o ConnectTimeout=10"
RSYNC="rsync -az --delete -e ssh -p ${SSH_PORT}"

log()  { printf '\033[1;32m[remote]\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31m[fail]\033[0m %s\n' "$*" >&2; exit 1; }

command -v rsync >/dev/null || die "本机缺少 rsync"

log "检查连通性与服务器前置条件（${REMOTE}）..."
${SSH} "${REMOTE}" 'command -v docker >/dev/null' || die "服务器缺少 docker：请先在服务器上执行 provision-debian12.sh"
${SSH} "${REMOTE}" "[ -d ${REMOTE_DIR} ]" || ${SSH} "${REMOTE}" "mkdir -p ${REMOTE_DIR}"

# ---------- 构建策略 ----------
if [[ "$MODE" == "offline" ]]; then
  log "离线模式：本机构建（node_modules + dist）..."
  [[ -d node_modules ]] || { echo "请先在本机执行 pnpm install" >&2; exit 1; }
  pnpm build
  pnpm build:web
  log "本机构建完成（core/services/web）"
fi

# ---------- 同步 ----------
log "同步源码到 ${REMOTE}:${REMOTE_DIR} ..."
$RSYNC --exclude .git --exclude .pnpm-store --exclude .docker-buildx \
       --exclude '*/coverage' --exclude '*/test-results' --exclude 'doc/' \
       ./ "${REMOTE}:${REMOTE_DIR}/"

if [[ "$MODE" == "offline" ]]; then
  log "离线模式补充同步：node_modules 与构建产物（体积较大，视带宽需数分钟）..."
  $RSYNC node_modules "${REMOTE}:${REMOTE_DIR}/"
  for d in packages/protocol packages/play-center-core services/play-center-server services/game-center; do
    $RSYNC "$d/dist" "${REMOTE}:${REMOTE_DIR}/$d/"
  done
  $RSYNC apps/client-web/dist "${REMOTE}:${REMOTE_DIR}/apps/client-web/"
fi

# ---------- 服务器上执行部署 ----------
log "在服务器上执行 deploy-server.sh（mode=${MODE}, port=${APP_PORT}）..."
${SSH} "${REMOTE}" "cd ${REMOTE_DIR} && bash deploy/deploy-server.sh --mode ${MODE}" \
  "APP_PORT=${APP_PORT}"

# ---------- 最终验证 ----------
log "从本机侧做端到端验证（HTTP + WebSocket 前置）..."
${SSH} "${REMOTE}" "curl -sf http://127.0.0.1:${APP_PORT}/healthz" || die "服务器侧健康检查失败"
log "部署完成。浏览器访问: http://${HOST}:${APP_PORT}"
log "WebSocket: ws://${HOST}:${APP_PORT}/ws 与 ws://${HOST}:${APP_PORT}/ws/play"
log "如需对外发布，建议执行 deploy/setup-reverse-proxy.sh 配置 HTTPS 反向代理"
