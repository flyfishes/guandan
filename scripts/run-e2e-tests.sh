#!/usr/bin/env bash
# 启动测试服务并执行端到端联调（真实 WebSocket 多客户端）
set -euo pipefail
cd "$(dirname "$0")/.."
pnpm --filter @guandan/protocol --filter @guandan/play-center-core --filter @guandan/play-center-server --filter @guandan/game-center run build
pnpm test:e2e
