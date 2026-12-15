# 掼蛋网络游戏平台 — 部署与运维手册

> **全新 Debian 12 服务器一键部署**：见 [DEBIAN12-QUICKSTART.md](./DEBIAN12-QUICKSTART.md)（三条脚本：系统初始化 → 推送部署 → 可选 HTTPS 反代）。

> 适用版本：Phase 1（Play Center **SERVER 模式** + Web 客户端）。
> Android / iOS 端与 Client Host（P2P）模式暂缓，见 [DECISIONS.md](../DECISIONS.md)。

---

## 1. 架构概览

```text
[浏览器 Web 客户端]
     │  ws(s)://<host>/ws        （Game Center：登录 / 房间 / 匹配 / 战绩）
     │  ws(s)://<host>/ws/play   （Play Center：对局操作 / 增量事件 / 快照）
     ▼
┌──────────────────────────────────────────────────────┐
│  单进程 Node.js 服务（services/game-center）           │
│  ├─ HTTP  : /healthz  /api/replay/:code  /api/stats/:id  静态资源(SPA) │
│  ├─ WS /ws       Game Center 网关                      │
│  ├─ WS /ws/play  Play Center 网关（Server Host）       │
│  │     └─ RoomRunner × N（每桌一个实例，含 Bot 决策器）│
│  └─ 存储：内存（InMemoryStore，可替换为 PG/Redis 实现）│
└──────────────────────────────────────────────────────┘
```

- **单进程、零外部依赖**即可运行：不需要数据库、Redis 或对象存储。
- 存储层通过 `IStore` 接口抽象（`services/game-center/src/store/store.ts`），后续接入 PostgreSQL / Redis 时仅需新增实现并在 `createApp()` 中注入。
- 一阶段 **所有对局均为 Server Host 模式**；`HostMode.CLIENT_P2P` 等枚举已在协议中预留。

## 2. 环境要求

| 项目 | 要求 |
| --- | --- |
| Node.js | ≥ 20（推荐 22/24 LTS） |
| pnpm | ≥ 9（仓库锁定 `pnpm@11.28.5`，`packageManager` 字段） |
| 操作系统 | Linux / macOS / Windows（Docker 方式仅需 Docker） |
| 端口 | 默认 `3000`（HTTP + 两个 WebSocket 路径复用同一端口） |

## 3. 本地开发

```bash
# 1) 安装依赖（首次）
pnpm install

# 2) 构建共享包（protocol / core / play-center-server / game-center）
pnpm build

# 3) 启动服务（默认 3000 端口）
pnpm start
#    等价于：node services/game-center/dist/main.js

# 4) 另开终端启动 Web 开发服务器（Vite，热更新；/ws 代理到 3000）
pnpm dev:web
#    浏览器打开 http://localhost:5173
```

生产形态（服务端直接托管 Web 静态资源，单端口）：

```bash
pnpm build:web
pnpm start:static
#    等价于：PORT=3000 STATIC_DIR=apps/client-web/dist node services/game-center/dist/main.js
#    浏览器打开 http://localhost:3000
```

### 3.1 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `3000` | HTTP/WebSocket 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址 |
| `PLAY_ENDPOINT` | `ws://localhost:$PORT/ws/play` | 下发给客户端的 Play Center 接入地址；**对外部署时必须改成公网可达地址** |
| `PUBLIC_PROTO` | `ws` | 对外协议，HTTPS 部署时设为 `wss` |
| `PUBLIC_HOST` | `localhost:$PORT` | 对外主机名（用于推导 `PLAY_ENDPOINT`） |
| `BOT_DELAY_MIN` / `BOT_DELAY_MAX` | `800` / `2200` | Bot 拟人化思考延迟（毫秒） |
| `STATIC_DIR` | （空） | Web 静态资源目录；为空时不提供静态文件（纯 API 服务） |

> 提示：`PLAY_ENDPOINT` 若不正确，客户端会拿到无法连接的对局地址。使用反向代理 + HTTPS 时，设置 `PUBLIC_PROTO=wss`、`PUBLIC_HOST=game.example.com`。

## 4. Docker 部署

仓库提供多阶段 `Dockerfile`（见 `deploy/Dockerfile`）与 Compose 编排：

```bash
# 构建并启动（映射到宿主机 3000 端口）
docker compose -f deploy/docker-compose.prod.yml up -d --build

# 查看日志 / 停止
docker compose -f deploy/docker-compose.prod.yml logs -f
docker compose -f deploy/docker-compose.prod.yml down
```

环境变量通过 `deploy/.env.production.example` 复制为 `.env.production` 后修改（**不要提交真实配置**）。

### 4.1 健康检查

```bash
curl -s http://127.0.0.1:3000/healthz
# {"ok":true,"clients":3}
```

`clients` 为当前 WebSocket 连接数（Game Center + Play Center 合计）。

## 5. Nginx 反向代理（HTTPS / WSS）

参考 `config/nginx/prod.conf`。关键点是 WebSocket 升级头：

```nginx
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_read_timeout 120s;   # WebSocket 长连接
}
```

服务端对应设置：`PUBLIC_PROTO=wss PUBLIC_HOST=game.example.com`。

## 6. 测试与质量

```bash
pnpm test          # 全部单元/集成/E2E 测试（327 个）
pnpm typecheck     # 全部包 TypeScript 类型检查
pnpm build         # 构建共享包
pnpm test:e2e      # 仅端到端联调（真实 WebSocket 多客户端）
pnpm smoke:web     # 对运行中的服务做冒烟（需先 pnpm start）
```

测试分层：

| 层 | 位置 | 覆盖 |
| --- | --- | --- |
| 协议 | `packages/protocol/test` | 信封校验、编解码 |
| 规则引擎 | `packages/play-center-core/test` | 牌型/逢人配/压制、进还贡/抗贡、接风/双下/过 A、超时托管、迁移、三档 AI、性能指标 |
| 对局服务 | `services/play-center-server/test` | RoomRunner 生命周期、超时、Bot 延迟、幂等、追帧/缺口补发、脱敏快照、录像 |
| 游戏中心 | `services/game-center/test` | 鉴权、房间、匹配（15s Bot 补位）、自动开局、Host 选举、结算落库、HTTP/WS 网关 |
| Web 客户端 | `apps/client-web/test` | `(epoch, seqNo)` 追帧规则、理牌、牌桌交互、进还贡防呆 |
| 端到端 | `tests/e2e` | 1 真人+3 Bot 整场、4 真人整场、排位匹配、断线重连、操作拒绝 |

## 7. 运维手册

### 7.1 关键指标

| 指标 | 获取方式 | 说明 |
| --- | --- | --- |
| 在线连接数 | `GET /healthz` → `clients` | 含 GC 与 PC 两类连接 |
| 进行中对局数 | 日志 / 进程内存 | 每桌一个 `RoomRunner`，结束后 60s 回收 |
| 单桌内存 | 约 1~3 MB | 引擎状态 + 事件日志（≤512 条） |

### 7.2 日志

服务端日志输出到 stdout。开局、对局结束等关键节点由 `console.log` 输出；每桌的详细行牌日志保存在引擎 `ctx.logs`（最近 500 条），可通过对局录像导出。

### 7.3 常见问题

| 现象 | 排查 |
| --- | --- |
| 页面显示“未连接” | 检查 `/healthz`；检查 Nginx 是否透传 `Upgrade` 头 |
| 开局后卡在“连接中” | `PLAY_ENDPOINT` 不是公网可达地址；HTTPS 站点必须用 `wss://` |
| 玩家出牌后其他端无反应 | 检查是否经代理缓冲了 WebSocket 帧（`proxy_buffering off`） |
| 重启后战绩丢失 | 一阶段为内存存储，重启即清空；接入 PG/Redis 后持久化（见第 8 节） |

## 8. 后续演进（Phase 2+）

1. **持久化**：实现 `IStore` 的 PostgreSQL 版本（`services/game-center/migrations/` 已提供建表 SQL 模板），录像写入对象存储。
2. **Protobuf**：`packages/protocol` 预留 `Codec` 接口，替换 `JsonCodec` 即可。
3. **Client Host / P2P**：Android/iOS 端 + WebRTC DataChannel（`packages/p2p-transport` 待实现），Host 选举入口已预留 `GameCenterService.electHostMode()`。
4. **多进程拆分**：`GameCenterService` 与 `PlayCenterGateway` 已通过 `SessionManager`/`launchMatch` 解耦，可拆为两个服务并以 Redis 共享票据。
