#!/usr/bin/env bash
# 一键启动本地开发：构建共享包 → 启动服务端（3000）→ 启动 Web 开发服务器（5173）
set -euo pipefail
cd "$(dirname "$0")/.."

echo "[dev-up] 安装依赖..."
pnpm install --store-dir .pnpm-store

echo "[dev-up] 构建共享包..."
pnpm --filter @guandan/protocol --filter @guandan/play-center-core --filter @guandan/play-center-server --filter @guandan/game-center run build

echo "[dev-up] 启动服务端 (http://localhost:3000)..."
pnpm start &
SERVER_PID=$!

cleanup() {
  kill "$SERVER_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

# 等待服务端就绪
for i in $(seq 1 30); do
  curl -sf http://127.0.0.1:3000/healthz >/dev/null 2>&1 && break
  sleep 0.5
done

echo "[dev-up] 启动 Web 开发服务器 (http://localhost:5173)..."
pnpm dev:web
