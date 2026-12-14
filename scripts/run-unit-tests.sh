#!/usr/bin/env bash
# 统一执行各包单元测试（可选：--coverage 输出覆盖率）
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ "${1:-}" == "--coverage" ]]; then
  pnpm -r run test:coverage
else
  pnpm -r run test
fi
