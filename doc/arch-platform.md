面向 **Web（PC/H5 浏览器）、Android、iOS** 三端互通的掼蛋游戏平台，结合已经确定的“Game Center（大厅/匹配/账号/战绩）+ Play Center（双模对局引擎：Server Host / 移动端 Client Host / 本地离线 + Bot 补位与托管）”架构，要让 **Server 端在轻负载下支撑尽量高的并发在线用户**，核心策略是：

1. **计算与带宽下沉**：好友房/休闲房在满足条件时走 `Client Host + WebRTC DataChannel`（P2P 直连），云端仅承担信令转发与迁移仲裁；单机练习全在本地运行。
2. **Server 端极简无状态化**：Game Center 网关/匹配/房间服务采用异步非阻塞 I/O 与内存分片，**排位对局中的高频出牌广播不经过大厅业务节点**，而是由轻量级 `Server Play Center` 实例独立承载，并在结算后异步批量落库。
3. **跨端代码复用**：核心规则引擎、牌型算法、Bot 决策器与状态机用 **TypeScript** 编写一套代码，同时复用于 Node.js/Bun 服务端、Web（Web Worker）以及 Android/iOS（Capacitor WebView 内的 Web Worker）。

## 一、 整体技术选型推荐总览

| **层级 / 模块** | **推荐技术栈** | **选型理由与轻负载优势** |
| --- | --- | --- |
| **共享核心引擎**<br>（规则/牌型/AI/状态机） | **TypeScript**（可选关键热路径编译为 **WASM**） | **一套代码三端 + 服务端复用**，彻底消除规则分叉；单局 108 张牌逻辑轻量，CPU 占用极低。 |
| **Game Center 网关与业务服务** | **Node.js（Fastify）** 或 **Bun** + **WebSocket（`ws` / `uWebSockets.js`）** | 单机可轻松维持数万至十万级长连接；异步事件驱动非常适合信令转发、房间状态机与匹配队列。 |
| **匹配与在线状态存储** | **Redis Cluster**（内存 Sorted Set / Hash / PubSub） | 毫秒级匹配队列、在线状态与房间路由表；避免高频房间心跳与匹配轮询打穿关系型数据库。 |
| **核心业务数据库** | **PostgreSQL** | 强一致性存储账号、段位、资产、对局元信息与审计哈希；配合分区表按月归档战绩流水。 |
| **对局录像/回放归档** | **对象存储（S3 / 阿里云 OSS / 腾讯云 COS）** | 将整局洗牌 Seed、操作序列与交叉签名压缩（Gzip/Zstd）后异步写入对象存储，单局仅几 KB，存储与带宽成本极低。 |
| **P2P 直连与信令通道** | **WebRTC `RTCDataChannel`** + **自建/云托管 STUN**；移动端通过**原生 WebRTC 桥接** | 好友房走 P2P 承载出牌与快照同步，云端仅转发小体积 `SDP/ICE` 信令，大幅节省对局转发带宽。 |
| **Web 客户端** | **React 18/19 + Vite + TypeScript + Canvas/PixiJS** | 首屏加载快、支持 PWA/Service Worker 离线缓存单机模式；牌桌用 Canvas/PixiJS 渲染保障 60fps。 |
| **Android / iOS 客户端** | **Capacitor** 封装同一套 Web 代码 + **少量原生插件** | 共享同一套 TypeScript 引擎与全部 UI/状态层；原生层只补齐 WebRTC 桥接、震动、推送、前后台与网络监听。 |

## 二、 支撑超高并发在线的 Server 轻负载架构设计

### 1. 控制面与对局面物理分离

- **大厅信令层（Game Center）**：只处理登录鉴权、好友/房间列表、匹配入队、P2P 探测与信令转发、纪元号签发、迁移仲裁、战绩查询。这类请求低频且包体小，单台 4C8G 节点即可承载大量并发连接。
- **对局执行层（Play Center）**：

  - 好友房满足条件时选举 `Client Host`，云端**零对局算力与零牌桌流量**。
  - 排位赛、含 Web 端玩家的房间或 P2P 兜底局才分配 `Server Play Center` 实例（如按房间分片挂载在独立的轻量 Worker/Pod 中，单局内存占用仅约几 MB，局间结算完立即释放）。

### 2. 降低数据库与网络 I/O 压力的 4 个关键做法

- **结算异步批量落库**：对局进行中的每一次“出牌/过牌”只在内存状态机中推进，**不写数据库**；仅在单局结束或整场“过 A”结束时，将最终结算结果与录像存证异步写入队列，再批量持久化到 PostgreSQL 与对象存储。
- **高频消息二进制化（Protobuf）**：增量事件、快照同步使用 `protobufjs` 编码，比 JSON 体积小 50%~70%，显著降低云端 `Server Host` 出口带宽。
- **房间级增量同步**：常规出牌只推送增量事件（`seq_no + 1`），仅在断线重连、新节点加入或 Host 迁移时发送按玩家视角脱敏的完整快照。
- **匹配池分层与超时 Bot 补位**：用 Redis 有序集合（ZSET）按段位分桶匹配，休闲模式超过预设等待窗口（15 秒）后由 Bot 补齐，减少长尾等待连接占用；排位赛不使用 Bot 补位。

### 3. 推荐部署拓扑（从低成本起步到高并发扩容）

```text
 [Web / Android / iOS 客户端]
        │                                │
        │ WSS(信令/大厅/战绩)              │ WebRTC DataChannel(P2P 直连)
        │                                │ (好友房、全员移动端时优先直连，省云端流量)
        ▼                                ▼
 ┌───────────────────┐          [Client Host 本地 Play Center]（仅移动端）
 │ Game Center 网关   │
 │ (Fastify / uWS)   │──▶ [Server Play Center 实例池]（排位 / 含 Web 端玩家 / P2P 兜底）
 └─────────┬─────────┘
           │
   ┌───────┴─────────┐
   ▼                 ▼
 [Redis Cluster]   [PostgreSQL + 对象存储]
 (匹配/在线/路由)   (账号/段位/录像归档)
```

- **起步/中小规模阶段**：1 台云服务器部署 Game Center + Server Play Center + Redis + PostgreSQL（Docker Compose 编排），配合公共 STUN 与好友房 P2P 直连，即可支撑可观的同时在线人数，运维成本最低。
- **高并发扩展阶段**：Game Center 无状态多实例水平扩容（前置 Nginx/云负载均衡）；匹配与房间状态集中到 Redis；Server Play Center 按房间维度独立扩缩容；对局录像异步写入对象存储。

## 三、 技术选型修正说明

本节记录对初版选型中相互矛盾之处的修正，避免后续实现走偏。

### 1. 移动端 WebRTC：使用原生桥接，不依赖 WebView 内置能力

- **问题**：Capacitor 的 Android WebView 与 iOS WKWebView 对 WebRTC `RTCDataChannel` 的支持并不完整，尤其在蜂窝网络、严格 NAT 与 TURN 中继场景下存在连接不稳定或 ICE 卡住的已知问题。若直接依赖 WebView 内置 WebRTC，P2P 模式在移动端将不可靠。
- **修正**：移动端的 `RTCPeerConnection` / `RTCDataChannel` 通过**原生 WebRTC 桥接插件**实现（Android 使用 `org.webrtc` 库，iOS 使用 `WebRTC.xcframework`），由 Capacitor 插件把建连、收发消息暴露为与浏览器一致的异步接口。上层 `PlayCenterClientAdapter` 面向该接口编程，不感知底层差异。
- **影响**：需要为 Android / iOS 各维护一个薄桥接层（约几百行原生代码），换取 P2P 模式在三端行为一致。Web 端继续使用浏览器原生 WebRTC。

### 2. 渲染方案：三端统一使用 Web 技术栈，不引入 Unity / Cocos

- **问题**：初版 UI 文档曾提到移动端可用 Unity / Cocos Creator 渲染。这与“Capacitor 共享同一套 TypeScript 引擎与 UI”的方案直接冲突——引入第二套渲染栈意味着牌桌 UI 需要重写两遍，且引擎与 UI 之间的通信需要额外桥接。
- **修正**：三端统一使用 **React + PixiJS（Canvas/WebGL）** 渲染牌桌，通过 Capacitor 打包到 Android / iOS。震动、推送、前后台监听等系统能力通过 Capacitor 原生插件补齐。不再引入 Unity / Cocos。
- **性能兜底**：27 张手牌的拖拽与动画属于轻量级 2D 渲染，PixiJS 在中低端移动设备上可以稳定 60fps；若后续出现特定机型性能问题，针对性优化 PixiJS 的批渲染与纹理图集，而不是更换渲染栈。

### 3. 对局同步：增量事件为主，快照为辅

- **问题**：初版参考实现每处理一个事件就向所有 Peer 广播一次完整快照（含全部手牌），与“常规出牌只推增量”的设计目标矛盾，且会泄露其余玩家手牌。
- **修正**：Host 维护带序号的事件日志，常规行牌只推送 `PC_EVENT_BATCH` 增量事件；仅在重连、迁移或 Peer 主动请求时下发按玩家视角脱敏的 `ViewSnapshot`。详见《arch-net.md》第三节。

### 4. Client Host 的适用范围

- **修正**：Client Host 仅支持 Android / iOS 客户端，Web 端不能担任 Client Host。Client Host 被定义为不可信模式，默认仅用于休闲局；比赛局是否允许使用由 Game Center 运营开关决定，默认关闭。详见《prd.md》2.1 ~ 2.3 节。

## 四、 跨端选型权衡建议

选 **Web（React + Vite + PixiJS）+ 移动端（Capacitor + 原生 WebRTC 桥接）**。`PlayCenterEngine` 与状态机可直接复用，Service Worker 还能天然支持 Web 端离线单机玩电脑；原生层只承担 WebView 做不好的部分（WebRTC 桥接、系统推送、前后台与网络监听、震动）。若后续遇到个别复杂动画或原生 WebRTC 性能瓶颈，再针对性优化或补充原生插件，不更换整体架构。
