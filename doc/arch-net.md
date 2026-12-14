# 跨平台掼蛋网络通信协议与分布式同步设计

本设计面向 **Web（PC/H5 浏览器）、Android、iOS** 三端，连接 **Game Center（中心化大厅与信令服务）** 与 **Play Center（双模对局引擎：Server Host 或 Client Host）**。

- **传输通道分层**：

  - **Game Center 控制面**：全程走 `WSS`（WebSocket over TLS），负责账号、组队、匹配、房间、WebRTC 信令转发、对局纪元号签发、迁移仲裁与战绩回放存证。
  - **Play Center 对局面**：

    - `Server Host` 模式：4 个客户端均通过 `WSS` 直连云端 Play Center 容器。
    - `Client Host` 模式（仅当房间内真人玩家全部为 Android / iOS 客户端时可用）：选出的 Host 节点在本地运行 Play Center 引擎（含 Bot 决策器），其余 Peer 节点通过 **WebRTC `RTCDataChannel`（有序可靠通道 `ordered: true`）** 与 Host 建立 P2P 直连；若 NAT 穿透失败，直接回退至 `Server Host` 模式。
- **编码格式策略**：开发联调与 Web 调试阶段使用强类型 **JSON**，生产环境高频对局消息（增量事件、检查点快照、心跳）使用 **Protobuf（proto3）**，降低带宽占用并提升序列化性能。
- **角色与权威**：Host（Server Host 或 Client Host）是全局**唯一权威**，负责全部规则校验、Bot 决策、事件生成与广播。**Peer 端不运行对局状态机**，不做状态矛盾阻断与作弊裁决，只负责“渲染脱敏视图”与“发送操作请求”。

## 一、 核心网络通信协议（Protobuf + JSON 对照定义）

### 1. 通用信封与消息头规范

所有 `WSS` 与 `RTCDataChannel` 消息均封装在统一信封中，确保幂等、保序、防重放与双向兼容：

```protobuf
syntax = "proto3";
package guandan.net.v1;

enum MsgType {
  MSG_TYPE_UNSPECIFIED = 0;

  // --- Game Center 信令与房间 ---
  GC_AUTH_REQ = 101;
  GC_AUTH_RESP = 102;
  GC_ROOM_CREATE_REQ = 110;
  GC_ROOM_JOIN_REQ = 111;
  GC_ROOM_STATE_SYNC = 112;
  GC_ADD_BOT_REQ = 113;
  GC_MATCH_ENQUEUE_REQ = 120;
  GC_MATCH_FOUND_NOTIFY = 121;

  // --- Host 选举与 WebRTC 信令 ---
  NET_PROBE_REPORT_REQ = 201;
  HOST_ELECT_NOTIFY = 202;
  RTC_SIGNAL_SDP = 203;
  RTC_SIGNAL_ICE = 204;
  HOST_MIGRATE_START_NOTIFY = 205;
  HOST_MIGRATE_COMPLETE_NOTIFY = 206;
  HOST_LOST_REPORT = 207;
  NET_REPROBE_REQ = 208;            // Host 失联后，Game Center 要求剩余真人重新探测
  RECOVERY_SHARE_REPORT = 209;      // 迁移时各端上报本家留存的恢复数据

  // --- Play Center 对局控制与状态 ---
  PC_JOIN_SESSION_REQ = 301;
  PC_GAME_SNAPSHOT = 302;           // 检查点快照 / 重连全量快照（按玩家视角脱敏）
  PC_DEAL_CARDS_NOTIFY = 303;
  PC_TRIBUTE_REQ = 310;
  PC_TRIBUTE_NOTIFY = 311;
  PC_RETURN_TRIBUTE_REQ = 312;
  PC_RETURN_TRIBUTE_NOTIFY = 313;
  PC_PLAY_CARDS_REQ = 320;
  PC_PLAY_CARDS_NOTIFY = 321;
  PC_TURN_CHANGE_NOTIFY = 322;
  PC_HOSTAGE_TOGGLE_REQ = 330;
  PC_ROUND_OVER_NOTIFY = 340;
  PC_MATCH_OVER_NOTIFY = 341;
  PC_EVENT_BATCH = 350;             // 增量事件批量推送（常规同步方式）
  PC_EVENT_GAP_REQ = 351;           // Peer 发现序号缺口时请求补发
  PC_RESYNC_REQ = 352;              // Peer 请求全量快照
  PC_ERROR_NOTIFY = 353;            // Host 拒绝操作时返回原因

  // --- 通用链路 ---
  SYS_HEARTBEAT_PING = 901;
  SYS_HEARTBEAT_PONG = 902;
  SYS_ERROR_NOTIFY = 999;
}

message Envelope {
  string msg_id = 1;       // UUID，用于去重与请求-响应关联
  MsgType msg_type = 2;
  int64 timestamp_ms = 3;  // 发送端 UTC 毫秒时间戳
  uint32 seq_no = 4;       // 会话内单调递增序号（Host→Peer 的对局事件序号），仅下行对局消息填写
  uint32 epoch = 5;       // 对局纪元号，由 Game Center 签发，每次 Host 迁移 +1
  string room_id = 6;
  string match_id = 7;
  string sender_id = 8;   // 发送者 user_id；Host 校验其与连接绑定身份一致
  uint32 seat_no = 9;     // 发送者座位号（仅 Peer→Host 请求填写，由 Host 校验）
  bytes payload = 10;     // Protobuf 序列化后的具体消息体
}
```

**关键字段语义**：

| 字段 | 说明 |
| :--- | :--- |
| `epoch` | 对局纪元号。开局时 Game Center 签发 `epoch = 1`；每次 Host 迁移（无论迁往新 Client Host 还是云端）`epoch + 1`，并随 `HOST_MIGRATE_COMPLETE_NOTIFY` 下发。所有对局消息必须携带，**接收方只接受 `epoch` 等于当前纪元的消息**。 |
| `seq_no` | Host 侧对局事件序号，**在每个纪元内从 1 开始单调递增**，每条对局事件 +1。纪元切换后序号重新计数，因此状态新旧统一按 `(epoch, seqNo)` 字典序比较。 |
| `sender_id` / `seat_no` | Host 以连接绑定的身份为准，忽略消息体中自报的 `sender_id`；`seat_no` 必须与该连接绑定的座位一致，否则拒绝并回 `PC_ERROR_NOTIFY`。 |
| `msg_id` | 请求去重：同一 `msg_id` 的重复请求只处理一次。 |

### 2. 关键业务消息体定义

#### A. 牌与牌型基础结构

```protobuf
message Card {
  int32 id = 1;       // 0..107 两副牌唯一标识
  int32 suit = 2;     // 0:方片 1:梅花 2:红桃 3:黑桃 4:王
  int32 rank = 3;     // 2..13(2..K), 14(A), 15(小王), 16(大王)
  int32 weight = 4;   // 当前级牌逻辑权重(2..17)
  bool is_wild = 5;   // 是否为当前级别红桃逢人配
}

message HandPattern {
  string pattern_type = 1; // SINGLE, PAIR, TRIPLE, FULL_HOUSE, STRAIGHT, TRIPLE_PAIR, STEEL_PLATE, BOMB_4..BOMB_8_PLUS, STRAIGHT_FLUSH, KING_BOMB
  int32 main_weight = 2;
  int32 length = 3;
  repeated Card cards = 4;
}
```

#### B. 网络探测与 Host 选举消息

```protobuf
message PeerRttMetric {
  string target_user_id = 1;
  int32 rtt_ms = 2;
  bool direct_capable = 3;   // 是否可在当前 NAT 下直连
}

message NetProbeReportReq {
  string probe_round_id = 1; // 探测轮次：开局为 "open"，迁移重探测时为新的 UUID
  string nat_type = 2;       // FULL_CONE, RESTRICTED_CONE, PORT_RESTRICTED, SYMMETRIC
  bool is_charging = 3;
  int32 battery_level = 4;   // 0..100
  string platform = 5;       // WEB, ANDROID, IOS
  repeated PeerRttMetric peers = 6;
}

enum HostMode {
  HOST_MODE_UNSPECIFIED = 0;
  HOST_MODE_SERVER = 1;         // 云端 Play Center 容器
  HOST_MODE_CLIENT_P2P = 2;     // 移动端客户端本地 Play Center + WebRTC DataChannel
  HOST_MODE_LOCAL_OFFLINE = 3;  // 纯单机离线（1 真人 + 3 Bot）
}

message HostElectNotify {
  HostMode host_mode = 1;
  string host_user_id = 2;   // CLIENT_P2P 时为被选中的玩家 user_id；SERVER 时为空
  string play_endpoint = 3;  // SERVER 模式下云端 Play Center 接入地址
  string session_token = 4;  // 对局接入鉴权票据
  int32 level_rank = 5;      // 初始级牌（默认 2）
  uint32 epoch = 6;          // 本局当前纪元号
}

message HostMigrateStartNotify {
  uint32 old_epoch = 1;
  string reason = 2;         // HOST_HEARTBEAT_LOST / CHANNEL_DEGRADED / HOST_RESIGNED
}

message HostMigrateCompleteNotify {
  HostMode host_mode = 1;
  string host_user_id = 2;
  string play_endpoint = 3;
  string session_token = 4;
  uint32 new_epoch = 5;      // 恒等于 old_epoch + 1
  string authoritative_recovery_id = 6; // Game Center 采纳的权威恢复数据标识
}
```

#### C. 出牌请求、广播与托管消息

```protobuf
message PlayCardsReq {
  int32 seat_no = 1;       // 请求者座位号（Host 与连接绑定座位比对）
  bool is_pass = 2;        // true 表示“不出”
  repeated int32 card_ids = 3;
}

message PlayCardsNotify {
  int32 seat_no = 1;
  bool is_pass = 2;
  HandPattern pattern = 3;        // 非 pass 时填充识别结果
  int32 remaining_count = 4;      // 该玩家剩余手牌数
  bool is_finished = 5;           // 是否刚出完手牌
  bool is_jiefeng = 6;            // 是否触发接风
  int32 next_turn_seat = 7;       // 下一位出牌座位号
  int64 turn_deadline_ms = 8;     // 本轮出牌截止时间戳
  int64 turn_remaining_ms = 9;    // 本轮剩余毫秒数（迁移恢复时用于恢复倒计时）
}

message HostageToggleReq {
  int32 seat_no = 1;
  bool enable_hostage = 2;        // true 开启 AI 托管，false 取消托管
}

// ===== 增量事件同步 =====
message GameEvent {
  uint32 seq_no = 1;
  int64 timestamp_ms = 2;
  oneof event {
    DealDone deal_done = 10;
    TributeState tribute_state = 11;    // 进贡阶段状态（谁贡给谁、可选牌）
    TributeSubmitted tribute_submitted = 12;
    ReturnSubmitted return_submitted = 13;
    PlayCards play_cards = 14;          // 同 PlayCardsNotify
    TurnChanged turn_changed = 15;
    HostageChanged hostage_changed = 16;
    RoundSettled round_settled = 17;
    MatchEnded match_ended = 18;
    ErrorNotify error = 19;
  }
}

message EventBatch {
  uint32 from_seq = 1;     // 本批第一条事件序号
  uint32 to_seq = 2;       // 本批最后一条事件序号（连续、无缺口）
  repeated GameEvent events = 3;
}

message EventGapReq {
  uint32 from_seq = 1;     // 缺失区间起点
  uint32 to_seq = 2;       // 本端已收到的最大序号（缺口终点之前）
}

message ResyncReq {
  uint32 last_seq = 1;     // 本端当前已有的事件序号
}
```

#### D. 对局视图快照（脱敏）

Host 每隔固定事件数或阶段切换时生成**按玩家视角脱敏的检查点快照**，并只在重连、迁移时下发：

```protobuf
message ViewSnapshot {
  uint32 epoch = 1;
  uint32 last_seq_no = 2;     // 快照对应的对局事件序号
  int32 viewer_seat = 3;      // 接收该快照的座位
  MatchInfo match_info = 4;   // 级牌、双方级别、局数、主攻方
  RoundStateInfo round_state = 5;
  repeated Card my_hand = 6;  // 仅本家手牌明文
  repeated PlayerPublicInfo players = 7; // 各家剩余牌数、托管/离线状态、是否出完
  TableState table = 8;       // 桌面当前压制牌型、最近出牌、当前轮到谁、剩余倒计时
}
```

#### E. 迁移恢复数据（端侧留存，迁移时上报）

为解决“Host 失联后残局数据从哪里来”的问题，采用**纯端侧协同恢复**，不依赖服务端保存对局状态。做法是：发牌完成后，每家客户端在自己本地留存一份**仅本家可解或仅由服务端托管密钥解密的手牌密文**，Host 失联时各端把留存的密文上报给 Game Center，由 Game Center（或新 Host）还原完整残局。

```protobuf
message HandShare {
  int32 seat_no = 1;
  bytes encrypted_hand = 2;      // 该座位初始手牌的密文（见下方加密方式）
  string key_scheme = 3;         // "RECIPIENT_KEY"（仅对应玩家可解）或 "SERVER_ESCROW"（服务端托管密钥）
  string share_id = 4;           // 该份数据的唯一标识
  string checksum = 5;           // 明文手牌排序后的哈希，用于迁移后校验还原结果
}

message RecoveryShareReport {
  uint32 epoch = 1;             // 上报端所知的当前纪元
  uint32 last_seq_no = 2;       // 上报端已应用的最新事件序号
  repeated HandShare shares = 3;// 本端留存的全部手牌密文份额
  ViewSnapshot local_view = 4;  // 本端视角快照（用于交叉比对公开状态）
}
```

**手牌密文的两种留存方式**（房间类型二选一，由 Game Center 在开局时决定并随 `HostElectNotify` 告知）：

| 方式 | 适用场景 | 做法 |
| :--- | :--- | :--- |
| `RECIPIENT_KEY`（仅对应玩家可解） | 好友房 / 休闲局（Client Host） | 发牌时由 Host 生成一次性数据密钥加密每家手牌，并用**对应玩家的公钥**封装该数据密钥。每家客户端留存：自己的手牌密文 + 自己的封装密钥；同时留存其余三家手牌的密文（无密钥，无法解密）。迁移时新 Host 向各家收集封装密钥，逐家解密还原。 |
| `SERVER_ESCROW`（服务端托管密钥） | 排位赛 / 比赛局（Server Host） | 云端 Host 在发牌后把**洗牌种子或各家手牌的密文**连同解密密钥托管在 Game Center 的内存中（不落库，对局结束即销毁）。迁移（云端实例漂移）时新实例从 Game Center 取回。 |

> **信任说明**：`RECIPIENT_KEY` 方式下，原 Client Host 作为发牌方仍然知道全部手牌（它必须知道才能运行对局），该方式解决的是“Host 失联后残局可恢复”，**不解决 Host 偷看问题**。这正是 Client Host 被定义为不可信模式的原因（见《prd.md》2.2 节）。

### 3. JSON 联调示例（增量事件批量推送 `PC_EVENT_BATCH`）

```json
{
  "msg_id": "550e8400-e29b-41d4-a716-446655440000",
  "msg_type": "PC_EVENT_BATCH",
  "timestamp_ms": 1797165200120,
  "seq_no": 48,
  "epoch": 1,
  "room_id": "RM_884920",
  "match_id": "MT_20261213_0091",
  "sender_id": "host_u1001",
  "payload": {
    "from_seq": 47,
    "to_seq": 48,
    "events": [
      {
        "seq_no": 47,
        "play_cards": {
          "seat_no": 1,
          "is_pass": false,
          "pattern": {
            "pattern_type": "STRAIGHT_FLUSH",
            "main_weight": 9,
            "length": 5,
            "cards": [
              { "id": 14, "suit": 3, "rank": 5, "weight": 5, "is_wild": false },
              { "id": 18, "suit": 3, "rank": 6, "weight": 6, "is_wild": false },
              { "id": 22, "suit": 3, "rank": 7, "weight": 7, "is_wild": false },
              { "id": 26, "suit": 3, "rank": 8, "weight": 8, "is_wild": false },
              { "id": 107, "suit": 2, "rank": 2, "weight": 15, "is_wild": true }
            ]
          },
          "remaining_count": 12,
          "is_finished": false,
          "is_jiefeng": false
        }
      },
      {
        "seq_no": 48,
        "turn_changed": {
          "current_turn_seat": 2,
          "turn_deadline_ms": 1797165230120,
          "turn_remaining_ms": 30000
        }
      }
    ]
  }
}
```

## 二、 WebRTC P2P 建连与 Client Host 选举信令流程

### 1. 选举准入与打分规则

当房间为**好友房/休闲约战局**、人数凑齐（真人 + 电脑共 4 席），且**所有真人玩家均使用 Android / iOS 客户端**时，Game Center 执行以下步骤；否则直接分配 `Server Host`：

1. **过滤不合规节点**：排除后台挂起、电量 < 15% 且未充电、或与**任意一名其他真人玩家**无法直连（`direct_capable == false`）的客户端。
2. **计算 Host 综合得分**：对候选真人客户端 i，设其余真人集合为 P（|P| ∈ {1, 2, 3}）：

   Score(i) = 100 − max(RTT(i, j)) − 0.3 × Σ RTT(i, j) + B_platform(i) + B_power(i)，j ∈ P

   - 要求 max RTT(i, j) < 120 ms。
   - 平台加成 B_platform：稳定 Wi-Fi 下的移动端略高于蜂窝网络，避免切网抖动。
3. **兜底判定**：若无任何真人满足直连门槛，Game Center 立即分配云端 `Server Host`（`HOST_MODE_SERVER`），跳过 WebRTC 建连。

### 2. 信令交互时序（星型拓扑：Peer 直连 Host）

为降低 Mesh 全连接复杂度并便于统一状态机管理，采用**星型 P2P 拓扑**：选出的 `Client Host` 充当 Play Center 服务端，其余 1~2 名真人 `Peer` 各自与 `Host` 建立独立的 `RTCPeerConnection` 与 `RTCDataChannel`。

```text
Peer B        Game Center (信令服务)         Client Host (被选定玩家)
  │                 │                              │
  ├──1. NET_PROBE_REPORT_REQ ──▶│◀── 1. NET_PROBE_REPORT_REQ ──┤
  │                 │                              │
  │                 ├──2. 计算得分并选举 Host ───────▶│
  │                 ├──3. HOST_ELECT_NOTIFY(Host) ──▶│  (启动本地 Play Center 引擎)
  │◀── 3. HOST_ELECT_NOTIFY ──────┤                  │
  │    (host_user_id, epoch=1)    │                  │
  │                 │◀── 4. RTC_SIGNAL_SDP(Offer) ───┤
  │                 │    [target: Peer B]            │
  │◀── 5. RTC_SIGNAL_SDP(Offer) ──┤                  │
  ├── 6. RTC_SIGNAL_SDP(Answer) ─▶│                  │
  │                 ├── 7. RTC_SIGNAL_SDP(Answer) ──▶│
  │                 │                              │
  ├── 8. RTC_SIGNAL_ICE ────────▶│───── 8. RTC_SIGNAL_ICE ──────▶│
  │◀── 8. RTC_SIGNAL_ICE ────────┤◀──── 8. RTC_SIGNAL_ICE ───────┤
  │                 │                              │
  ╞═════════════════ 9. RTCDataChannel 打开 (P2P 直连就绪) ═══════╡
  │                 │                              │
  ├── 10. PC_JOIN_SESSION_REQ ────────────────────────────────────▶│
  │◀── 11. PC_GAME_SNAPSHOT(全量初始状态，epoch=1) ─────────────────┤
  │◀── 12. PC_EVENT_BATCH(增量事件) ─────────────────────────────────┤
```

- **超时降级**：若 `HOST_ELECT_NOTIFY` 下发后 5 秒内任一 Peer 未完成 `RTCDataChannel` 打开（如企业防火墙/对称 NAT 阻塞），Game Center 触发超时降级，将整局切换至 `HOST_MODE_SERVER`（此时纪元号 +1）。

## 三、 Host 断线迁移与状态同步机制

### 1. 状态同步模型：增量事件 + 检查点快照

- **增量事件为主**：Host 的每一次对局状态变更（发牌完成、进贡、还贡、出牌、过牌、托管变更、结算）都生成一条带 `seq_no` 的 `GameEvent`，按序号连续推送给所有 Peer（可合并为 `PC_EVENT_BATCH`）。**常规行牌只推增量，不推全量快照。**
- **检查点快照为辅**：每 32 个 `seq_no` 或每次阶段切换时，Host 为每个座位生成一份**脱敏**的 `ViewSnapshot`（含该玩家视角的手牌、桌面状态、轮次与倒计时、`last_seq_no` 与 `epoch`），仅在重连、迁移或 Peer 主动请求时下发。
- **序号缺口补发**：Peer 检测到 `seq_no` 跳号时，发送 `PC_EVENT_GAP_REQ(from, to)`；Host 从事件日志中补发对应区间；若缺口已超出 Host 保留的事件日志窗口，或 200 ms 内未补齐，Peer 发送 `PC_RESYNC_REQ` 请求全量快照。
- **重连追帧**：Peer 掉线重连后发送 `PC_JOIN_SESSION_REQ(last_epoch, last_seq_no)`；Host 校验 `last_epoch == 当前 epoch` 且日志窗口内有序列时补发增量，否则下发最新 `ViewSnapshot`。

### 2. 纪元号（epoch）与旧 Host 围栏（Fencing）

Host 迁移过程中，最大的风险是“旧 Host 在网络恢复后带着旧状态重新出现，并继续向 Peer 广播”。为此引入纪元号与围栏机制：

- **纪元号由 Game Center 签发**：开局 `epoch = 1`；每次迁移 Game Center 先广播 `HOST_MIGRATE_START_NOTIFY(old_epoch)`，仲裁完成后广播 `HOST_MIGRATE_COMPLETE_NOTIFY(new_epoch = old_epoch + 1, authoritative_recovery_id)`。
- **Host 侧围栏**：Host 启动或接管时，必须先向 Game Center 提交 `HOST_FENCE_ACK(epoch)`，Game Center 校验该 `epoch` 为最新纪元后才向其下发会话票据（`session_token`）。持有旧纪元票据的 Host 发出的任何消息都会被 Game Center 与 Peer 拒绝。
- **Peer 侧围栏**：Peer 只应用 `epoch == currentEpoch` 的消息，并要求同一纪元内 `seq_no` 严格连续递增；收到 `epoch < currentEpoch` 的消息直接丢弃，收到 `epoch > currentEpoch` 的消息则暂存并请求快照。
- **状态比较规则**：任何快照或事件是否可应用，按 `(epoch, seqNo)` 字典序比较，**不再使用单纯的 `seqNo >= localSeqNo`**：

   | 情形 | 处理 |
   | :--- | :--- |
   | `epoch > localEpoch` | 接受并覆盖本地状态（先完成迁移握手） |
   | `epoch == localEpoch` 且 `seqNo > localSeqNo` | 正常应用增量 |
   | `epoch == localEpoch` 且 `seqNo <= localSeqNo` | 丢弃（重复或乱序） |
   | `epoch < localEpoch` | 丢弃，并视为旧 Host 残留消息 |

- **迁移期间冻结**：迁移通常 < 3 s。期间牌桌 UI 展示“正在切换对局主机，请稍候…”，出牌倒计时暂停并按原剩余时间续计。

### 3. Host 失联检测

当担任 `Client Host` 的玩家因杀进程、切后台超时或网络断开导致心跳丢失（连续 3 个周期未收到心跳，约 3.0 s）时，启动 **Host Migration（主机迁移）**：

1. **失联判定**：任一 Peer 检测到与 Host 的 `RTCDataChannel` 关闭或心跳超时，或 Game Center 检测到 Host 的 WSS 心跳丢失，即判定 Host 失联。
2. **进入迁移态**：Game Center 广播 `HOST_MIGRATE_START_NOTIFY`，冻结对局。
3. **重新探测**：Game Center 向所有在线真人下发 `NET_REPROBE_REQ`，要求剩余真人之间**重新进行一轮轻量 P2P 探测**并上报 `NET_PROBE_REPORT_REQ(probe_round_id = 新 UUID)`，不得复用开局时的探测数据。
4. **恢复数据收集与仲裁**：各在线真人向 Game Center 上报 `RECOVERY_SHARE_REPORT`，内容包括本端已应用的 `last_seq_no`、本端视角快照以及本端留存的全部 `HandShare`。
5. **权威基线确定**：Game Center 在**同一纪元**内选取 `last_seq_no` 最大的一份（若并列则按 `checksum` 一致者优先，再以先到者优先）作为权威恢复基线，并记为 `authoritative_recovery_id`。
6. **新 Host 选拔与接管**：
   - **首选本地接管**：若重新探测后仍有满足两两直连条件的节点，Game Center 选出得分最高者作为新 `Client Host`，下发 `HOST_MIGRATE_COMPLETE_NOTIFY(new_epoch, authoritative_snapshot)`；新 Host 先向 Game Center 确认纪元（围栏确认），再在本地恢复引擎、接管原 Host 座位（自动开启 AI 托管），并与各 Peer 重建 DataChannel。
   - **云端兜底接管**：若仅剩 1 名真人或剩余真人间无法 P2P 直连，Game Center 直接在云端拉起 `Server Host` 实例，注入权威恢复数据并接管对局。
7. **残局还原**：新 Host 拿到权威基线（公开状态 + 事件日志）与各家的 `HandShare` 后：
   - 以权威基线的 `last_seq_no` 对应的公开状态为起点；
   - 用各家提供的封装密钥（`RECIPIENT_KEY` 方式）或 Game Center 托管密钥（`SERVER_ESCROW` 方式）解密得到各家的**初始手牌**；
   - 从初始手牌中**减去**截至 `last_seq_no` 已出过的牌、加上已收到的进贡/还贡牌，重放得到各家当前手牌；
   - 用各 `HandShare.checksum` 校验还原结果，不一致则以 `last_seq_no` 最大者的公开状态为准并记录异常。
8. **旧 Host 围栏**：若原 Host 随后恢复联网，它持有的仍是旧纪元票据，其消息会被 Game Center 与所有 Peer 拒绝；它将收到 `HOST_MIGRATE_COMPLETE_NOTIFY`，丢弃本地旧状态，并以普通 Peer 身份重新加入（其座位若仍在行牌中则已处于托管状态，可由玩家取消托管继续游戏）。

## 四、 关键异常与边界兜底策略

| **异常场景** | **判定条件** | **兜底与恢复策略** |
| --- | --- | --- |
| **出牌消息乱序/重复** | 同一纪元内收到 `seq_no <= local_seq_no` 或 `msg_id` 已处理 | 依据 `msg_id` 幂等丢弃重复包；若 `seq_no > local_seq_no + 1`，暂存乱序包并在 `200ms` 内发送 `PC_EVENT_GAP_REQ` 请求补齐，超时则发送 `PC_RESYNC_REQ` 请求全量快照。 |
| **收到旧纪元消息** | `epoch < currentEpoch` | 直接丢弃；若连续收到则上报 Game Center，由其强化对旧 Host 的围栏。 |
| **WebRTC 通道中途恶化** | 连续 `5s` 丢包率 `> 15%` 或 `RTT > 400ms` | 优先尝试 ICE 重启（ICE Restart）；若仍无法恢复低延迟，由 Game Center 触发向 `Server Host` 的热迁移（纪元号 +1）。 |
| **Peer 操作被拒绝** | Host 校验出牌/进还贡不合法，或 `seat_no` 与连接绑定座位不一致 | Host 回 `PC_ERROR_NOTIFY(reason)`，Peer 仅展示提示并按最新权威状态刷新视图，**不做本地裁决**。 |
| **对局作弊争议** | 玩家举报 | 仅在战后由 Game Center 调取录像存证（种子 + 操作流水）进行统计核验与回放复核；Client Host 模式下无法证明 Host 未偷看手牌，相关对局按不可信对局处理。 |
| **迁移恢复数据不一致** | 各端上报的 `last_seq_no` 或 `checksum` 不一致 | 以同一纪元内 `last_seq_no` 最大者为基线；若手牌还原校验失败则标记对局异常并终止，不计入战绩。 |
