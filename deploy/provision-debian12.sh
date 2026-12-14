#!/usr/bin/env bash
# =============================================================================
# 掼蛋平台 · Debian 12 (bookworm) 全新服务器初始化脚本
# 作用：系统准备 + 安装 Docker Engine + Docker Compose 插件 + 防火墙基础规则
# 用法：以 root（或 sudo 用户）在目标服务器上执行
#       bash provision-debian12.sh
# 幂等：重复执行安全（已安装的组件会跳过）
# =============================================================================
set -euo pipefail

# ---------- 可配置项 ----------
APP_PORT="${APP_PORT:-3000}"              # 对外服务端口
SSH_PORT="${SSH_PORT:-22}"                # 已使用的 SSH 端口（防火墙放行用）
ENABLE_UFW="${ENABLE_UFW:-yes}"           # 是否配置 ufw 防火墙（no 则跳过）
DEPLOY_USER="${DEPLOY_USER:-deploy}"      # 创建的部署专用用户（可登录 docker 组）

log()  { printf '\033[1;32m[init]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[warn]\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31m[fail]\033[0m %s\n' "$*" >&2; exit 1; }

[[ $(id -u) -eq 0 ]] || die "请以 root 运行（或 sudo bash provision-debian12.sh）"
. /etc/os-release
{ [[ "${ID:-}" == "debian" && "${VERSION_ID:-}" -ge 12 ]] || [[ "${ID:-}" == "ubuntu" ]]; } \
  || die "本脚本面向 Debian 12（bookworm）；当前为 ${PRETTY_NAME:-unknown}"

log "系统: ${PRETTY_NAME}"

# ---------- 1) 基础工具 ----------
log "安装基础工具..."
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ca-certificates curl gnupg git ufw rsync \
  logrotate cron jq >/dev/null

# ---------- 2) 时区与时钟同步 ----------
log "配置时区 Asia/Shanghai 与时钟同步..."
timedatectl set-timezone Asia/Shanghai 2>/dev/null || true
systemctl enable --now systemd-timesyncd 2>/dev/null || true

# ---------- 3) sysctl（WebSocket 长连接友好）----------
log "调优内核参数（连接队列 / 端口复用）..."
cat >/etc/sysctl.d/90-guandan.conf <<'SYSCTL'
# 掼蛋平台：长连接（WebSocket）友好调优
net.core.somaxconn = 4096
net.ipv4.tcp_max_syn_backlog = 4096
net.ipv4.ip_local_port_range = 10000 65000
net.ipv4.tcp_tw_reuse = 1
net.ipv4.tcp_keepalive_time = 600
net.ipv4.tcp_fin_timeout = 30
fs.file-max = 2097152
SYSCTL
sysctl --system >/dev/null

# ---------- 4) 文件描述符限制 ----------
log "提高进程文件描述符限制..."
cat >/etc/security/limits.d/90-guandan.conf <<'LIMITS'
* soft nofile 65535
* hard nofile 65535
root soft nofile 65535
root hard nofile 65535
LIMITS

# ---------- 5) 安装 Docker Engine（官方仓库）----------
if command -v docker >/dev/null 2>&1; then
  log "Docker 已安装: $(docker --version)"
else
  log "安装 Docker Engine（官方 apt 仓库）..."
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] \
https://download.docker.com/linux/debian ${VERSION_CODENAME:-bookworm} stable" \
    >/etc/apt/sources.list.d/docker.list
  apt-get update -qq
  apt-get install -y -qq docker-ce docker-ce-cli containerd.io \
    docker-buildx-plugin docker-compose-plugin >/dev/null
  log "Docker 安装完成: $(docker --version), Compose: $(docker compose version)"
fi

systemctl enable --now docker

# ---------- 6) 部署专用用户 ----------
if id "$DEPLOY_USER" >/dev/null 2>&1; then
  log "部署用户已存在: $DEPLOY_USER"
else
  log "创建部署用户: $DEPLOY_USER（用于 git pull / docker 操作，无需 root）"
  useradd -m -s /bin/bash -G docker "$DEPLOY_USER"
  mkdir -p "/home/$DEPLOY_USER/.ssh"
  # 若当前通过 SSH 公钥登录，复制授权键给部署用户（便于免密 rsync/git）
  if [[ -f /root/.ssh/authorized_keys ]]; then
    cp /root/.ssh/authorized_keys "/home/$DEPLOY_USER/.ssh/authorized_keys"
    chown -R "$DEPLOY_USER:$DEPLOY_USER" "/home/$DEPLOY_USER/.ssh"
    chmod 700 "/home/$DEPLOY_USER/.ssh"; chmod 600 "/home/$DEPLOY_USER/.ssh/authorized_keys"
    log "已复制 root 的 SSH 公钥到 $DEPLOY_USER（可直接以其身份部署）"
  fi
fi

# ---------- 7) 防火墙 ----------
if [[ "$ENABLE_UFW" == "yes" ]]; then
  log "配置防火墙（放行 ${SSH_PORT}/tcp 与 ${APP_PORT}/tcp）..."
  ufw allow "${SSH_PORT}/tcp" >/dev/null 2>&1 || true
  ufw allow "${APP_PORT}/tcp" >/dev/null 2>&1 || true
  # 如需 HTTPS 反代（§反代脚本会装 nginx），一并放行 80/443
  ufw allow 80/tcp >/dev/null 2>&1 || true
  ufw allow 443/tcp >/dev/null 2>&1 || true
  ufw --force enable
  ufw status | sed 's/^/  /'
else
  warn "跳过防火墙配置（ENABLE_UFW=no）。请自行确认云安全组放行 ${APP_PORT}/tcp。"
fi

# ---------- 8) 日志轮转（容器 JSON 日志由 compose 限制；系统日志兜底）----------
log "配置 logrotate..."
cat >/etc/logrotate.d/guandan <<'LOGROTATE'
/var/log/guandan/*.log {
  daily
  rotate 14
  compress
  missingok
  notifempty
  copytruncate
}
LOGROTATE
mkdir -p /var/log/guandan

# ---------- 9) 目录 ----------
log "创建部署目录 /opt/guandan ..."
mkdir -p /opt/guandan
chown -R "$DEPLOY_USER:$DEPLOY_USER" /opt/guandan

log "初始化完成。下一步："
log "  1) 以 $DEPLOY_USER 身份登录服务器"
log "  2) 执行 bash deploy-server.sh --mode build   （在服务器上拉源码并构建）"
log "     或本机执行 bash deploy-to-debian12.sh --host <服务器IP> --mode offline（传输产物离线部署）"
