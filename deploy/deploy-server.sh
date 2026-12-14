#!/usr/bin/env bash
# =============================================================================
# 掼蛋平台 · 在 Debian 12 服务器上部署/更新（服务器侧脚本）
# 前置：已执行 provision-debian12.sh（安装 Docker 等）
# 用法（以 deploy 用户在服务器上执行，位于 /opt/guandan 源码目录）：
#   bash deploy/deploy-server.sh --mode build            # 联网：git 拉源码→容器内构建
#   bash deploy/deploy-server.sh --mode offline          # 离线：使用本目录已上传的构建产物
#   bash deploy/deploy-server.sh --mode build --pull     # 构建前先 git pull 最新代码
# 可选环境变量：APP_PORT(默认3000) PLAY_ENDPOINT PUBLIC_PROTO PUBLIC_HOST IMAGE_TAG
# =============================================================================
set -euo pipefail
cd "$(dirname "$0")/.."   # 到源码根目录

MODE="build"; PULL="no"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode) MODE="$2"; shift 2;;
    --pull) PULL="yes"; shift;;
    *) echo "未知参数: $1" >&2; exit 1;;
  esac
done
[[ "$MODE" == "build" || "$MODE" == "offline" ]] || { echo "--mode 只能是 build|offline" >&2; exit 1; }

APP_PORT="${APP_PORT:-3000}"
IMAGE_TAG="${IMAGE_TAG:-guandan-platform:0.1.0}"

log()  { printf '\033[1;32m[deploy]\033[0m %s\n' "$*"; }

command -v docker >/dev/null || { echo "未安装 docker：请先执行 provision-debian12.sh" >&2; exit 1; }
docker compose version >/dev/null 2>&1 || { echo "缺少 docker compose 插件" >&2; exit 1; }

# ---------- 源码更新 ----------
if [[ "$PULL" == "yes" ]]; then
  log "拉取最新代码..."
  git fetch --all --prune
  git reset --hard origin/"$(git rev-parse --abbrev-ref HEAD)"
fi

# ---------- 环境文件 ----------
if [[ ! -f .env.production ]]; then
  log "生成默认 .env.production（按需修改后重启服务）..."
  cat >.env.production <<ENV
# 对外可达地址：客户端浏览器必须能访问到；有域名/反代时改为 wss://域名/ws/play
PLAY_ENDPOINT=ws://$(hostname -I | awk '{print $1}'):${APP_PORT}/ws/play
PUBLIC_PROTO=ws
PUBLIC_HOST=$(hostname -I | awk '{print $1}'):${APP_PORT}
APP_PORT=${APP_PORT}
BOT_DELAY_MIN=800
BOT_DELAY_MAX=2200
ENV
  chmod 600 .env.production
  log "已生成 .env.production：PLAY_ENDPOINT=$(grep PLAY_ENDPOINT .env.production | cut -d= -f2)"
  warn "若通过反向代理/域名对外发布，请手工修改 PLAY_ENDPOINT 与 PUBLIC_* 后重启服务"
fi
set -a; . ./.env.production; set +a

# ---------- 构建 ----------
if [[ "$MODE" == "build" ]]; then
  log "容器内联网构建镜像 ${IMAGE_TAG}（首次约 3~6 分钟）..."
  DOCKER_BUILDKIT=1 docker build \
    ${HTTP_PROXY:+--build-arg HTTP_PROXY=$HTTP_PROXY} \
    ${HTTPS_PROXY:+--build-arg HTTPS_PROXY=$HTTPS_PROXY} \
    -f deploy/Dockerfile --target runtime -t "$IMAGE_TAG" .
else
  log "离线模式：使用已上传的构建产物构建 runtime-offline 镜像..."
  # offline 模式要求宿主机已有 node_modules 与 dist（由 deploy-to-debian12.sh rsync 上传）
  [[ -d node_modules && -d apps/client-web/dist ]] || {
    echo "离线模式需要先在本目录上传构建产物（node_modules 与各包 dist）" >&2
    echo "请在本机执行: bash deploy/deploy-to-debian12.sh --host <IP> --mode offline" >&2
    exit 1;
  }
  DOCKER_BUILDKIT=1 docker build -f deploy/Dockerfile --target runtime-offline -t "$IMAGE_TAG" .
fi

# ---------- 启动 ----------
log "写入 compose 运行配置（镜像 ${IMAGE_TAG}，端口 ${APP_PORT}）..."
export IMAGE_TAG APP_PORT
cat >docker-compose.runtime.yml <<COMPOSE
services:
  guandan:
    image: ${IMAGE_TAG}
    container_name: guandan
    restart: unless-stopped
    ports:
      - "${APP_PORT}:3000"
    environment:
      PORT: "3000"
      HOST: "0.0.0.0"
      PLAY_ENDPOINT: ${PLAY_ENDPOINT:-ws://localhost:${APP_PORT}/ws/play}
      PUBLIC_PROTO: ${PUBLIC_PROTO:-ws}
      PUBLIC_HOST: ${PUBLIC_HOST:-localhost:${APP_PORT}}
      BOT_DELAY_MIN: ${BOT_DELAY_MIN:-800}
      BOT_DELAY_MAX: ${BOT_DELAY_MAX:-2200}
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:3000/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 10s
    deploy:
      resources:
        limits: { memory: 1g, cpus: "2.0" }
    logging:
      driver: json-file
      options: { max-size: "20m", max-file: "5" }
COMPOSE

log "启动服务..."
docker compose -f docker-compose.runtime.yml up -d --force-recreate

# ---------- 自检 ----------
log "等待服务就绪..."
for i in $(seq 1 30); do
  curl -sf "http://127.0.0.1:${APP_PORT}/healthz" >/dev/null 2>&1 && break
  sleep 1
done
HEALTH=$(curl -s "http://127.0.0.1:${APP_PORT}/healthz" || echo unreachable)
log "健康检查: ${HEALTH}"
INDEX=$(curl -s "http://127.0.0.1:${APP_PORT}/" | grep -o '<title>[^<]*</title>' || echo "(无页面)")
log "页面: ${INDEX}"
docker ps --filter name=guandan --format '  容器: {{.Status}}'

log "部署完成：http://$(hostname -I | awk '{print $1}'):${APP_PORT}"
log "查看日志: docker logs -f guandan"
