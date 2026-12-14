# syntax=docker/dockerfile:1
# 掼蛋平台 Phase 1：单镜像包含 Game Center + Play Center（SERVER 模式）+ Web 静态资源
#
# 两种构建方式：
#  A) 标准联网构建（推荐）：docker compose -f deploy/docker-compose.prod.yml up -d --build
#  B) 离线/受限网络：先在宿主机执行 `pnpm install && pnpm build && pnpm build:web`，
#     再 `docker build -f deploy/Dockerfile --target runtime-offline -t guandan-platform:0.1.0 .`
#     （直接拷贝宿主机已构建好的产物与依赖，容器内无需访问 registry）

# ---------- A) 联网构建 ----------
FROM node:22-bookworm-slim AS build
WORKDIR /app
# 内网环境可通过 --build-arg HTTP_PROXY=... HTTPS_PROXY=... 传入代理
ARG HTTP_PROXY
ARG HTTPS_PROXY
ARG NO_PROXY
ENV http_proxy=${HTTP_PROXY} https_proxy=${HTTPS_PROXY} no_proxy=${NO_PROXY}
RUN corepack enable && corepack prepare pnpm@11.28.5 --activate
# 先拷贝 workspace 清单以利用缓存
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml* tsconfig.base.json .npmrc ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/play-center-core/package.json packages/play-center-core/
COPY services/play-center-server/package.json services/play-center-server/
COPY services/game-center/package.json services/game-center/
COPY apps/client-web/package.json apps/client-web/
COPY tests/e2e/package.json tests/e2e/
RUN pnpm install --frozen-lockfile || pnpm install
# 再拷贝源码并构建
COPY packages ./packages
COPY services ./services
COPY apps ./apps
COPY tests ./tests
RUN pnpm --filter @guandan/protocol --filter @guandan/play-center-core --filter @guandan/play-center-server --filter @guandan/game-center run build \
 && pnpm --filter @guandan/client-web run build

# ---------- B) 离线构建：使用宿主机产物（不依赖 build 阶段，容器内无需联网） ----------
FROM node:22-bookworm-slim AS runtime-offline
ENV NODE_ENV=production
WORKDIR /app
COPY package.json pnpm-workspace.yaml .npmrc ./
# 直接拷贝宿主机已安装的 node_modules（含 pnpm 符号链接结构）与已构建的 dist。
# 注意：pnpm 把每个 workspace 包的依赖链接放在该包自己的 node_modules 下，需一并拷贝。
COPY node_modules ./node_modules
COPY packages/protocol packages/protocol
COPY packages/play-center-core packages/play-center-core
COPY services/play-center-server services/play-center-server
COPY services/game-center services/game-center
COPY apps/client-web/package.json apps/client-web/package.json
COPY apps/client-web/node_modules apps/client-web/node_modules
COPY apps/client-web/dist apps/client-web/dist
# 宿主机文件权限（如 umask 077）可能导致 node 用户不可读：统一修正属主与读权限
COPY --chown=node:node package.json pnpm-workspace.yaml .npmrc ./
RUN chown -R node:node /app && chmod -R u=rwX,go=rX /app
ENV PORT=3000 HOST=0.0.0.0 STATIC_DIR=/app/apps/client-web/dist
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
USER node
CMD ["node", "services/game-center/dist/main.js"]

# ---------- 运行阶段（两种方式共用） ----------
FROM node:22-bookworm-slim AS runtime
# 运行阶段只需要 node：依赖已在构建阶段安装完成，无需 corepack/pnpm
ENV NODE_ENV=production
WORKDIR /app
COPY package.json pnpm-workspace.yaml .npmrc ./
COPY --from=build /app/node_modules ./node_modules
# pnpm 把 workspace 包之间的链接（@guandan/*）放在各包自己的 node_modules 下，必须一并拷贝，
# 否则容器内 import "@guandan/play-center-server" 解析失败 → 进程 exit 1 → 反复重启（DECISIONS.md I60）
COPY --from=build /app/packages/protocol/node_modules packages/protocol/node_modules
COPY --from=build /app/packages/protocol/package.json packages/protocol/package.json
COPY --from=build /app/packages/protocol/dist packages/protocol/dist
COPY --from=build /app/packages/play-center-core/node_modules packages/play-center-core/node_modules
COPY --from=build /app/packages/play-center-core/package.json packages/play-center-core/package.json
COPY --from=build /app/packages/play-center-core/dist packages/play-center-core/dist
COPY --from=build /app/services/play-center-server/node_modules services/play-center-server/node_modules
COPY --from=build /app/services/play-center-server/package.json services/play-center-server/package.json
COPY --from=build /app/services/play-center-server/dist services/play-center-server/dist
COPY --from=build /app/services/game-center/node_modules services/game-center/node_modules
COPY --from=build /app/services/game-center/package.json services/game-center/package.json
COPY --from=build /app/services/game-center/dist services/game-center/dist
COPY --from=build /app/apps/client-web/dist apps/client-web/dist
ENV PORT=3000 HOST=0.0.0.0 STATIC_DIR=/app/apps/client-web/dist
EXPOSE 3000
RUN chown -R node:node /app && chmod -R u=rwX,go=rX /app
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
USER node
CMD ["node", "services/game-center/dist/main.js"]
