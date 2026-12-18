# 掼蛋（Guàndàn）网络游戏平台

四人结对掼蛋网络游戏，实现 **Game Center（大厅/房间/匹配/战绩）+ Play Center（对局引擎，SERVER 模式）+ Web 客户端** 的完整闭环。

> **当前阶段：Phase 1** — Play Center **SERVER 模式** + **Web 客户端**。Android / iOS 端与 Client Host（P2P）模式暂缓，接口已预留。
> 设计文档见 [doc/](./doc)，实现决策与问题追踪见 [DECISIONS.md](./DECISIONS.md)，部署运维见 [deploy/README.md](./deploy/README.md)。

## 快速开始

```bash
pnpm install            # 安装依赖
pnpm build              # 构建共享包（protocol / core / play-center-server / game-center）
pnpm build:web          # 构建 Web 客户端
pnpm start:static       # 启动服务并托管 Web 页面 → http://localhost:3000
```

或使用 Docker（见 [deploy/README.md](./deploy/README.md#4-docker-部署)）。

开发模式（前后端热更新）：

```bash
pnpm dev                # 服务端 :3000
pnpm dev:web            # Web 开发服务器 :5173（/ws 自动代理到 :3000）
```

## 功能一览（Phase 1）

| 模块 | 已实现 |
| --- | --- |
| **规则引擎** | 108 张牌、级牌权重、红桃逢人配；全部常规牌型与炸弹等级（天王炸 > 八炸+ > 七炸 > 六炸 > 同花顺 > 五炸 > 四炸）；最大牌力优先识别；进贡/还贡（含全大牌兜底）、抗贡、双下配对与首出权；接风、双下提前结束；升级 +3/+2/+1、必打 A、过 A 判定与三次罚降 |
| **对局引擎** | 串行事件状态机；`seqNo`（同步）/`turnSeq`（拒绝过期操作）分离；出牌/进还贡超时由 Bot 代打；连续超时自动托管；主动托管/取消；Host 迁移状态与快照恢复 |
| **AI** | 三档难度（初级/进阶/大师）：手牌拆解估值、不顶队友、炸弹使用阈值、残局冲刺、队友送牌、记牌器；拟人化思考延迟 |
| **对局服务** | Server Host；WebSocket 接入鉴权（票据 + 纪元围栏）；座位绑定防伪造；`msgId` 幂等；增量事件 + 脱敏快照；断线重连按 `(epoch, seqNo)` 追帧、缺口补发；录像流水与回放码 |
| **游戏中心** | 游客登录（token 恢复会话）；好友房（6 位房间号、自定义局规、添加/移除电脑；人满且全员准备后自动开局）；排位房（准备制）；休闲匹配 15 秒超时 Bot 补位、排位匹配不补位；Server Host 分配；战绩（排位场次/胜率/双下/过 A）与回放查询；HTTP 健康检查与 API |
| **Web 客户端** | 登录/大厅/好友房/匹配/战绩；牌桌（纵向三段式布局：整个下部为我方手牌区；相对倒计时；桌面只显示最近一手出牌（至少停留 3 秒）、不出者显示“不出”标记；进还贡阶段显示“谁贡给谁”；按钮与状态机严格对齐）；纵列式理牌（炸弹/同花顺置左、逢人配高亮）；选牌（单击/双击整列/滑动连选吸附）、空格出牌、ESC 取消；牌型预览“将出：…”；一键提示（保护组合不拆牌）、对局记录查看（出牌明细）、超时等待按时递减、账号密码注册登录（游客数据合并）、段位与个人中心、手动组牌与恢复、牌桌上下分区与整圈出牌展示、横屏适配、剩牌≤10 显示；进还贡防呆（置灰不可选牌、兜底提示、推荐标记）；托管切换；结算面板 |

## 仓库结构

```text
packages/
  protocol/            通信协议类型与 JSON 编解码（Protobuf 预留）
  play-center-core/    规则引擎、牌型算法、AI、状态机（零外部依赖，可跨端复用）
services/
  play-center-server/  RoomRunner（对局生命周期/超时/追帧）、WS 网关、录像
  game-center/         鉴权、房间、匹配、Host 分配、结算落库、HTTP/WS 网关、组合根
apps/
  client-web/          React + Vite Web 客户端（牌桌、理牌、网络层、追帧）
tests/
  e2e/                 多客户端对全栈服务的端到端联调
deploy/                Dockerfile、docker-compose、部署手册
config/nginx/          生产反向代理示例
scripts/               本地启动、测试、冒烟脚本
doc/                   设计文档（输入）
DECISIONS.md           实现决策与问题追踪（人工确认项的推荐处理记录）
```

## 测试

```bash
pnpm test              # 全部 357 个测试
pnpm typecheck         # 类型检查
pnpm test:e2e          # 仅端到端（真实 WebSocket）
pnpm smoke:web         # 对运行中的服务做冒烟（需先 pnpm start）
```

| 包 | 测试数 | 覆盖 |
| --- | ---: | --- |
| `packages/protocol` | 9 | 信封校验、编解码 |
| `packages/play-center-core` | 149 | 牌型/逢人配/压制、进还贡/抗贡、接风/双下/过 A、超时托管、迁移、三档 AI（形势判断/配合/记牌器/自对弈基准）、性能指标 |
| `services/play-center-server` | 25 | 生命周期、超时、托管/取消托管状态机、Bot 延迟、幂等、追帧/补发、脱敏、录像 |
| `services/game-center` | 65 | 鉴权、昵称同步、房间、匹配、自动开局、Host 选举、结算、HTTP/WS 网关 |
| `apps/client-web` | 94 | `(epoch, seqNo)` 规则、相对倒计时、理牌、牌桌交互、进还贡防呆、大厅建房/加电脑/自动开局流程 |
| `tests/e2e` | 15 | 1 真人整场、4 真人整场、排位匹配、昵称同步、断线重连、操作拒绝、进还贡全链路（服务端与客户端视图串联） |

## AI 自对弈评测

架构与分阶段设计方案见 `doc/ai-self-play-design.md`，离线对弈场见 `tools/ai-arena/README.md`。

```bash
pnpm build:ai          # 构建 core + ai-arena
pnpm ai:seeds          # 生成/确认冻结种子集
pnpm ai:baseline -- --workers 32   # holdout 三档基线（约 8 分钟）
```

当前基线（holdout 1000 seeds，复式 2000 局/对阵）：整场 MASTER vs MEDIUM 胜率 93.8%、
MASTER vs EASY 99.0%、MEDIUM vs EASY 97.0%；结果与统计口径见 `tools/ai-arena/results/baseline.json`。
阶段 1 前（旧 MASTER）的基线保留在 `baseline-pre-stage1.json`（整场 MASTER vs MEDIUM 59.5%）。
启发式参数集中在 `packages/play-center-core/src/bot-params.ts`，搜索与验收不再改代码改权重。

阶段 1 参数搜索已完成并在 holdout 整场复核：候选对旧 MASTER 90.5%、对 MEDIUM 93.8%
（1000 seeds 复式，0 中止）；候选已提升为生产 MASTER 默认参数并重跑 baseline。
详情与消融见 `tools/ai-arena/results/stage1-report.md`。

## 实现过程中发现并修复的参考实现问题

详见 [DECISIONS.md](./DECISIONS.md) 第二节与第三节。要点：

- 过 A 判定误用 `attackTeam`（R4）、双下进贡后首出权（R1）
- `[大王, 逢人配]` 识别抛异常（I9）
- 进还贡阶段未维护 `currentTurnSeat` 导致整场卡死（I11）；超时代打重置超时计数（I12）
- 被拒绝操作占用广播序号造成序号空洞、Peer 永久停滞（I24）；新一局手牌不下发（I25）
- 两个 `WebSocketServer` 共享端口时握手失败（I16）；票据管理器实例不一致（I17）

## 许可证

内部项目，未指定开源许可证。
