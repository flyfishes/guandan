面向 **Web（PC/H5 浏览器）、Android、iOS** 三端互通的掼蛋网络游戏平台，结合已确定的 **Game Center（账号/匹配/房间/信令/战绩）+ Play Center（双模可迁移引擎：Server Host / 移动端 Client P2P Host / 本地离线 + Bot 补位与托管）** 以及 **Web + Capacitor 全 TypeScript 复用** 架构，采用 **Monorepo（pnpm workspace + Turborepo）** 组织代码。

以下是完整的开发目录框架与各目录职责说明：

## 一、 顶层 Monorepo 目录框架

```text
guandan-platform/
├── .github/                              # CI/CD 工作流与仓库规范
│   ├── workflows/
│   │   ├── ci.yml                        # Lint、类型检查、单元测试与构建流水线
│   │   ├── test-e2e.yml                  # 联调与端到端自动化测试流水线
│   │   └── deploy-staging.yml            # 测试/预发布环境自动构建与部署
│   ├── PULL_REQUEST_TEMPLATE.md
│   └── CODEOWNERS
│
├── .husky/                               # 本地 Git 钩子（提交前代码规范与单测校验）
│   ├── pre-commit
│   └── commit-msg
│
├── config/                               # 环境配置模板与本地开发配置
│   ├── env/
│   │   ├── .env.development              # 本地开发环境变量（含本地 STUN/Redis/PG）
│   │   ├── .env.staging                  # 预发布环境配置模板
│   │   └── .env.production.example       # 生产环境配置模板（脱敏占位）
│   └── nginx/
│       ├── dev.conf                      # 本地反向代理（WSS 信令 + Web 静态资源）
│       └── prod.conf                     # 生产网关路由与 WebSocket 升级配置
│
├── doc/                                  # 项目设计文档
│   ├── prd.md                            # 产品设计文档（含 Client Host 开关、Peer 职责、局规配置表）
│   ├── directory.md                      # 项目目录结构文档
│   ├── arch-platform.md                  # 平台技术架构文档（含技术选型修正说明）
│   ├── arch-net.md                       # 平台网络协议设计文档（含纪元号、围栏、增量事件、迁移恢复数据）
│   ├── arch-front-end-design.md          # Android、iOS 客户端前后台切换与 Host 迁移协同设计文档
│   ├── arch-gameCenter.md                # Game Center 信令转发、Client Host 选举与客户端双模接入实现文档
│   ├── game-rule.md                      # 游戏规则文档（含本平台局规约定）
│   ├── Algorithm.md                      # 游戏算法文档
│   ├── playCenter-State-machine.md       # Play Center 状态机设计文档
│   ├── ui.md                             # UI 设计文档
│   └── playCenter.ts                     # Play Center 参考实现代码
│
├── scripts/                              # 开发、测试、构建与运维自动化脚本
│   ├── dev-up.sh                         # 一键启动本地依赖（Redis/PG）与联调服务
│   ├── run-unit-tests.sh                 # 统一执行各包单元测试与覆盖率统计
│   ├── run-e2e-tests.sh                  # 启动测试环境并执行多端/双模联调测试
│   ├── build-mobile.sh                   # 构建 Web 产物并同步至 Android / iOS 壳工程
│   └── seed-test-accounts.ts             # 测试账号与虚拟 Bot 种子数据初始化脚本
│
├── packages/                             # 跨端与服务端共享核心包（纯 TypeScript）
│   ├── protocol/                         # 通信协议定义（Protobuf + JSON 联调兼容）
│   │   ├── proto/
│   │   │   └── guandan.proto
│   │   ├── src/
│   │   │   ├── index.ts
│   │   │   ├── types.ts
│   │   │   └── codec.ts
│   │   ├── test/
│   │   │   └── codec.test.ts             # 协议编解码与版本兼容测试
│   │   └── package.json
│   │
│   ├── play-center-core/                 # Play Center 共享核心引擎（规则、牌型、AI、状态机）
│   │   ├── src/
│   │   │   ├── types.ts                  # 牌、牌型、状态、座位、托管、结算类型
│   │   │   ├── deck.ts                   # 108 张牌初始化、洗牌、级牌权重与红桃“逢人配”
│   │   │   ├── evaluator.ts              # 含逢人配的牌型识别、顺子/连对/钢板/炸弹与压制
│   │   │   ├── tribute.ts                # 进贡、还贡（含全大牌兜底）、抗贡判定与合法牌校验
│   │   │   ├── bot-engine.ts             # 三档 AI 决策器（出牌、过牌、记牌、进还贡、托管）
│   │   │   ├── state-machine.ts          # 串行事件状态机（seqNo / turnSeq 分离）、增量事件输出与快照
│   │   │   └── index.ts
│   │   ├── test/
│   │   │   ├── evaluator.test.ts         # 逢人配/同花顺/炸弹/钢板/连对与压制单测
│   │   │   ├── tribute.test.ts           # 进贡、抗贡、还贡（含兜底）与双下同点配对单测
│   │   │   ├── bot-engine.test.ts        # 三档 AI 决策与托管行为单测
│   │   │   └── state-machine.test.ts     # 状态流转、过期轮次拒绝、接风、双下提前结束与快照单测
│   │   └── package.json
│   │
│   └── p2p-transport/                    # WebRTC DataChannel 与双模传输适配层
│       ├── src/
│       │   ├── host-election.ts          # Client Host 选举打分（仅移动端）、重新探测与 SERVER 兜底判定
│       │   ├── rtc-peer-manager.ts       # Offer/Answer/ICE 建连、ICE Restart 与断线检测
│       │   ├── event-sync.ts             # 增量事件日志、序号缺口补发与 (epoch, seqNo) 应用规则
│       │   ├── recovery-share.ts         # 发牌阶段手牌密文留存、迁移时上报与残局还原
│       │   └── index.ts
│       ├── test/
│       │   ├── host-election.test.ts     # 选举规则（含 Web 端排除、重探测）与降级逻辑单测
│       │   ├── event-sync.test.ts        # 增量事件、缺口补发、旧纪元围栏单测
│       │   └── recovery-share.test.ts    # 手牌密文留存与迁移还原单测
│       └── package.json
│
├── services/                             # 后端服务端模块（轻负载、高并发）
│   ├── game-center/                      # Game Center 服务（账号、房间、匹配、P2P 信令、纪元号管理、结算落库）
│   │   ├── src/
│   │   │   ├── main.ts                   # HTTP/WebSocket 网关入口
│   │   │   ├── auth/                     # 登录鉴权与会话校验
│   │   │   ├── lobby-room/               # 房间创建/加入、自定义局规、Bot 补位席位管理
│   │   │   ├── matchmaking/              # Redis 匹配队列与休闲场超时 Bot 补位调度
│   │   │   ├── signaling/                # 网络探测汇总、Host 选举、SDP/ICE 转发
│   │   │   ├── migration/                # 纪元号签发、旧 Host 围栏、恢复数据仲裁与新 Host 选拔
│   │   │   ├── settlement/               # 战绩异步入库、录像存证归档（PG + 对象存储）
│   │   │   └── store/                    # Redis 与 PostgreSQL 数据访问及迁移脚本
│   │   ├── migrations/                   # 数据库表结构迁移脚本（SQL）
│   │   ├── test/
│   │   │   ├── election.test.ts          # 信令与 Host 选举集成测试（含比赛局开关）
│   │   │   ├── migration.test.ts         # 纪元号围栏、重新探测与恢复数据仲裁测试
│   │   │   └── matchmaking.test.ts       # 匹配与休闲场超时 Bot 补位测试
│   │   ├── Dockerfile
│   │   └── package.json
│   │
│   └── play-center-server/               # 云端 Server Play Center 实例（排位赛 / 含 Web 端玩家 / P2P 兜底）
│       ├── src/
│       │   ├── main.ts                   # 对局 WebSocket 接入与房间实例生命周期管理
│       │   ├── room-runner.ts            # 封装 PlayCenterEngine + 出牌超时/AI 步进调度 + 增量事件推送
│       │   └── audit-replay.ts           # 录像存证与对局回放重演服务
│       ├── test/
│       │   └── room-runner.test.ts       # 云端对局生命周期、超时托管、增量推送与结算测试
│       ├── Dockerfile
│       └── package.json
│
├── apps/                                 # 客户端应用（Web + Android + iOS 共享底座）
│   ├── client-web/                       # Web 端主工程（React + Vite + TypeScript + PixiJS）
│   │   ├── public/
│   │   │   └── sw.js                     # Service Worker（离线单机练习模式缓存）
│   │   ├── src/
│   │   │   ├── main.tsx
│   │   │   ├── pages/                    # 登录、大厅/匹配、好友房、战绩与回放页
│   │   │   ├── table/                    # 牌桌 UI、纵列式理牌、逢人配高亮、进还贡防呆弹窗
│   │   │   ├── renderer/                 # PixiJS / Canvas 牌面与特效渲染层
│   │   │   ├── network/                  # Game Center WS 客户端 & Play Center 双模适配器（Peer 视图应用）
│   │   │   └── lifecycle/                # 切后台/切网监听、断线重连与按 (epoch, seqNo) 追帧
│   │   ├── test/
│   │   │   └── table-interaction.test.tsx # 理牌、选牌与进还贡防呆交互测试
│   │   ├── index.html
│   │   ├── vite.config.ts
│   │   └── package.json
│   │
│   └── mobile-shell/                     # 移动端原生壳工程（Capacitor 封装 Android / iOS）
│       ├── capacitor.config.ts           # Capacitor 配置与本地资源挂载
│       ├── plugins/
│       │   └── webrtc-bridge/            # 原生 WebRTC 桥接插件（DataChannel 收发接口，供 Host/Peer 复用）
│       ├── android/                      # Android 工程（NetworkCallback / 震动 / 推送 / 构建配置）
│       ├── ios/                          # iOS 工程（NWPathMonitor / 生命周期 / 震动 / 签名配置）
│       └── package.json
│
├── tests/                                # 跨模块联调、端到端与性能压测工程
│   ├── e2e/                              # 多客户端/双模端到端测试（Playwright / 模拟多端）
│   │   ├── p2p-host-flow.spec.ts         # 好友房 P2P 建连、Bot 补位与断线迁移（纪元号围栏）测试
│   │   ├── server-ranked-flow.spec.ts    # 排位赛 Server Host、进还贡与过 A 结算测试
│   │   └── reconnect-background.spec.ts  # 切后台/切网重连与 (epoch, seqNo) 追帧测试
│   └── load/                             # 服务端轻负载高并发压测脚本
│       └── ws-signaling-load.ts          # 模拟并发长连接、匹配与信令吞吐压测
│
├── deploy/                               # 部署编排、监控与基础设施配置
│   ├── docker-compose.dev.yml            # 本地开发一键拉起（Redis + PostgreSQL + MinIO/对象存储模拟）
│   ├── docker-compose.prod.yml           # 单机/中小规模生产部署编排
│   ├── k8s/                              # 高并发生产集群部署清单
│   │   ├── namespace.yml
│   │   ├── game-center-deployment.yml
│   │   ├── play-center-deployment.yml
│   │   └── hpa.yml                       # 自动扩缩容策略
│   └── monitoring/                       # 日志、指标与健康检查配置
```

## 二、 核心目录设计要点说明

### 1. `packages/play-center-core` 保持“零外部依赖”

- 不依赖 Node.js 专属模块，也不依赖 DOM 或移动端原生 API，只依赖标准 TypeScript。
- 这样同一套代码既可以在 `services/play-center-server` 运行，也可以在移动端 Client Host 的 WebView Worker 或单机离线模式运行，且单元测试无需启动网络或 UI。
- 该引擎**只在 Host 上运行**；Web 端与未被选为 Host 的移动端不加载状态机的权威运行路径，只渲染脱敏视图并发送操作请求。

### 2. `services/game-center` 与 `services/play-center-server` 职责分离

- **`game-center` 保持轻量化**：只做长连接信令、房间路由、匹配入队、P2P 选举、纪元号签发与迁移仲裁、结算落库，排位赛中的高频出牌消息不经过大厅业务节点。
- **`play-center-server` 按需拉起**：仅在排位赛、房间内含 Web 端玩家、或好友房 P2P 直连失败兜底时创建对局实例，结束即回收，降低常驻内存与带宽消耗。

### 3. `apps/client-web` 与 `apps/mobile-shell` 共享主业务

- 牌桌状态视图订阅、纵列式智能理牌、进还贡防呆校验与重连追帧逻辑集中在 `apps/client-web/src` 中实现，通过 `apps/mobile-shell` 打包为 Android 与 iOS 应用。
- 原生层只补齐 WebView 做不好的部分：**原生 WebRTC 桥接**（`plugins/webrtc-bridge`）、切网/切后台监听、震动与系统推送。Client Host 模式仅在这两个移动端可用，Web 端不担任 Client Host。

### 4. 对局同步与迁移

- **增量事件为主**：Host 维护带序号的事件日志，常规行牌只推送 `PC_EVENT_BATCH`；仅在重连、迁移或 Peer 主动请求时下发按玩家视角脱敏的快照。
- **纪元号与围栏**：每次 Host 迁移由 Game Center 签发新的 `epoch`，所有状态按 `(epoch, seqNo)` 比较，旧 Host 的消息被拒绝。
- **端侧协同恢复**：发牌阶段各家留存仅本家可解（或服务端托管密钥）的手牌密文，迁移时上报并由 Game Center 仲裁，新 Host 据此还原残局，不依赖服务端保存对局过程状态。

### 5. 分层测试体系：

- **包级单测**（packages/*/test、services/*/test、apps/client-web/test）：隔离验证牌型与逢人配算法、进还贡/抗贡/接风/过 A 规则、状态机过期轮次拒绝、增量事件与围栏、Host 选举（含 Web 端排除与重新探测）、迁移恢复与 UI 防呆逻辑。

- **端到端与压测**（tests/e2e、tests/load）：覆盖 CLIENT_P2P 与 SERVER 双模联调、切后台/切网重连、Host 迁移与旧 Host 围栏，以及服务端高并发长连接压测。
