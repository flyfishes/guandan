#!/usr/bin/env bash
# =============================================================================
# 掼蛋平台 · 在 Debian 12 服务器上配置 Nginx 反向代理 + HTTPS（Let's Encrypt）
# 可选：无域名时执行 --http-only 仅做 80 端口反代（客户端用 ws:// 访问）
# 用法（root）：
#   bash deploy/setup-reverse-proxy.sh --domain game.example.com            # HTTPS
#   bash deploy/setup-reverse-proxy.sh --domain game.example.com --email me@x.com
#   bash deploy/setup-reverse-proxy.sh --http-only --port 3000              # 仅 HTTP
# =============================================================================
set -euo pipefail
DOMAIN=""; EMAIL=""; HTTP_ONLY="no"; APP_PORT="${APP_PORT:-3000}"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain) DOMAIN="$2"; shift 2;;
    --email) EMAIL="$2"; shift 2;;
    --http-only) HTTP_ONLY="yes"; shift;;
    --port) APP_PORT="$2"; shift 2;;
    *) echo "未知参数: $1" >&2; exit 1;;
  esac
done
[[ $(id -u) -eq 0 ]] || { echo "请以 root 运行" >&2; exit 1; }
[[ -n "$DOMAIN" || "$HTTP_ONLY" == "yes" ]] || { echo "需要 --domain 或 --http-only" >&2; exit 1; }

log()  { printf '\033[1;32m[proxy]\033[0m %s\n' "$*"; }

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq && apt-get install -y -qq nginx >/dev/null
systemctl enable --now nginx

CONF="/etc/nginx/sites-available/guandan.conf"
if [[ "$HTTP_ONLY" == "yes" ]]; then
  log "写入 HTTP 反代配置（端口 ${APP_PORT}）..."
  cat >"$CONF" <<NGINX
server {
  listen 80 default_server;
  server_name _;
  location / { proxy_pass http://127.0.0.1:${APP_PORT}; proxy_http_version 1.1; proxy_set_header Upgrade \$http_upgrade; proxy_set_header Connection "upgrade"; proxy_set_header Host \$host; proxy_set_header X-Real-IP \$remote_addr; proxy_read_timeout 120s; proxy_buffering off; }
}
NGINX
else
  log "安装 certbot 并签发证书（${DOMAIN}）..."
  apt-get install -y -qq certbot python3-certbot-nginx >/dev/null
  cat >"$CONF" <<NGINX
server {
  listen 80;
  server_name ${DOMAIN};
  location / { proxy_pass http://127.0.0.1:${APP_PORT}; proxy_http_version 1.1; proxy_set_header Upgrade \$http_upgrade; proxy_set_header Connection "upgrade"; proxy_set_header Host \$host; }
}
NGINX
  ln -sf "$CONF" /etc/nginx/sites-enabled/guandan.conf
  nginx -t && systemctl reload nginx
  certbot --nginx -d "$DOMAIN" ${EMAIL:+-m "$EMAIL"} --agree-tos --redirect --non-interactive
  # certbot --nginx 会改写 conf 追加 443/SSL；再补齐 WebSocket 长连接细节
  cat >"$CONF" <<'NGINX2'
# 由 certbot 维护 SSL 证书；以下为手工整理的完整反代配置
NGINX2
  certbot certificates >/dev/null 2>&1 && true
  # 重新生成带 WSS 的完整配置（certbot 已装好证书文件）
  CERT_DIR="/etc/letsencrypt/live/${DOMAIN}"
  cat >"$CONF" <<NGINX2
server {
  listen 80; server_name ${DOMAIN};
  return 301 https://\$host\$request_uri;
}
server {
  listen 443 ssl http2; server_name ${DOMAIN};
  ssl_certificate ${CERT_DIR}/fullchain.pem;
  ssl_certificate_key ${CERT_DIR}/privkey.pem;
  ssl_protocols TLSv1.2 TLSv1.3;
  client_max_body_size 64k;
  location /ws { proxy_pass http://127.0.0.1:${APP_PORT}; proxy_http_version 1.1; proxy_set_header Upgrade \$http_upgrade; proxy_set_header Connection "upgrade"; proxy_set_header Host \$host; proxy_read_timeout 120s; proxy_buffering off; }
  location /api/ { proxy_pass http://127.0.0.1:${APP_PORT}; proxy_set_header Host \$host; }
  location = /healthz { proxy_pass http://127.0.0.1:${APP_PORT}; access_log off; }
  location / { proxy_pass http://127.0.0.1:${APP_PORT}; proxy_set_header Host \$host; }
}
NGINX2
  log "配置证书自动续期检查..."
  systemctl enable --now certbot.timer 2>/dev/null || true
fi

ln -sf "$CONF" /etc/nginx/sites-enabled/guandan.conf
rm -f /etc/nginx/sites-enabled/default
nginx -t
systemctl reload nginx
log "反向代理已就绪。同时更新 /opt/guandan/.env.production 的对外地址："
if [[ -f /opt/guandan/.env.production ]]; then
  PROTO=$([[ "$HTTP_ONLY" == "yes" ]] && echo ws || echo wss)
  HOSTVAL=$([[ "$HTTP_ONLY" == "yes" ]] && echo "127.0.0.1:${APP_PORT}" || echo "$DOMAIN")
  sed -i "s#^PLAY_ENDPOINT=.*#PLAY_ENDPOINT=${PROTO}://${HOSTVAL}/ws/play#; s#^PUBLIC_PROTO=.*#PUBLIC_PROTO=${PROTO}#; s#^PUBLIC_HOST=.*#PUBLIC_HOST=${HOSTVAL}#" /opt/guandan/.env.production
  cd /opt/guandan && docker compose -f docker-compose.runtime.yml up -d --force-recreate 2>/dev/null || \
    (cd /opt/guandan && docker compose -f docker-compose.runtime.yml --env-file .env.production up -d --force-recreate 2>/dev/null || true)
  log "已重启容器以应用新的 PLAY_ENDPOINT"
fi
log "完成。访问: $([[ "$HTTP_ONLY" == "yes" ]] && echo "http://服务器IP" || echo "https://${DOMAIN}")"
