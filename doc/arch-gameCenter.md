**Game Center** 的信令转发与 `Client Host` 选举逻辑实现，以及客户端将 `PlayCenterEngine` 接入 **WebSocket** 与 **WebRTC `RTCDataChannel`** 的双模架构方案（包含可运行示例）。

## 一、 整体连接与角色模型

在双模架构下，连接分两层协作：

1. **Game Center（中心化信令与房间服务，走 WebSocket）**：

   - 维护房间内真人与 Bot 席位、接收各端上报的网络探测结果（NAT 类型、与其余真人的 `RTT`、`directCapable`、电量/充电状态）。
   - 执行 `Client Host` 选举：当房间为好友房/休闲约战局、**所有真人玩家均使用 Android / iOS 客户端**、且至少有一名真人可与其余真人低延迟直连时，选出得分最高的真人为 `CLIENT_P2P` Host；否则回退为 `SERVER` 模式。
   - 签发并管理对局纪元号（`epoch`），对旧 Host 实施围栏。
   - 仅在建连或迁移阶段转发 `SDP`、`ICE` 信令与仲裁恢复数据；**对局行牌数据不经过 Game Center 转发**。
2. **Play Center 对局面（走 WebRTC `RTCDataChannel` 或 `Server WebSocket`）**：

   - **`CLIENT_P2P` 模式**：被选中的真人客户端在本地运行 `PlayCenterEngine`（充当权威 Host），并通过 `RTCDataChannel` 与其余 `Peer` 直连；**`Peer` 端不运行权威状态机**，只做两件事：渲染脱敏视图、发送出牌/进贡/托管等操作请求。所有合法性校验与 Bot 决策均在 Host 上完成。
   - **`SERVER` 模式**：所有客户端通过 WebSocket 连接到云端 `PlayCenterEngine` 实例，客户端角色与 `CLIENT_P2P` 下的 `Peer` 完全相同。

**关于 Client Host 的信任级别**：Client Host 运行在玩家设备上，设备主人可以读取其内存，因此该模式被定义为**不可信模式**，默认只用于休闲局。是否允许比赛局使用由 Game Center 的运营开关决定，默认关闭。详见《prd.md》2.1 ~ 2.3 节。

## 二、 Game Center 信令转发与 Host 选举逻辑（TypeScript / Node.js 示例）

```ts
/**
 * Game Center 信令转发与 Client Host 选举示例
 */

export type PlatformType = "WEB" | "ANDROID" | "IOS";
export type HostMode = "SERVER" | "CLIENT_P2P";

/** RTT 阈值（毫秒）：候选 Host 到其余每个真人的直连延迟都必须低于该值 */
export const HOST_ELECT_RTT_LIMIT_MS = 120;

export interface PeerProbeItem {
  targetUserId: string;
  rttMs: number;
  directCapable: boolean;
}

export interface NetProbeReport {
  userId: string;
  probeRoundId: string; // 每轮探测的唯一标识，开局与每次迁移重探测各不相同
  natType: "FULL_CONE" | "RESTRICTED_CONE" | "PORT_RESTRICTED" | "SYMMETRIC";
  isCharging: boolean;
  batteryLevel: number;
  platform: PlatformType;
  peers: PeerProbeItem[];
}

export interface RoomSeat {
  seatNo: number;
  userId: string | null; // null 表示空位或 Bot
  isBot: boolean;
  botDifficulty?: "EASY" | "MEDIUM" | "MASTER";
}

export interface HostElectionResult {
  roomId: string;
  hostMode: HostMode;
  hostUserId: string | null;
  playWsEndpoint?: string;
  epoch: number; // 本次选举对应的纪元号
}

export interface SignalEnvelope {
  type:
    | "NET_PROBE_REPORT"
    | "HOST_ELECT_NOTIFY"
    | "RTC_SDP"
    | "RTC_ICE"
    | "HOST_LOST_REPORT"
    | "NET_REPROBE_REQ"
    | "HOST_MIGRATE_START"
    | "HOST_MIGRATE_COMPLETE"
    | "RECOVERY_SHARE_REPORT";
  roomId: string;
  fromUserId: string;
  toUserId?: string;
  payload: unknown;
}

export interface WsTransport {
  sendToUser(userId: string, msg: SignalEnvelope): void;
}

export class GameCenterSignalingService {
  /** roomId -> (probeRoundId -> (userId -> report)) */
  private probesByRoom = new Map<string, Map<string, Map<string, NetProbeReport>>>();
  private roomHosts = new Map<string, HostElectionResult>();
  /** roomId -> 当前纪元号 */
  private roomEpoch = new Map<string, number>();

  constructor(
    private readonly transport: WsTransport,
    private readonly serverPlayWsEndpoint: string,
    /** 运营开关：是否允许比赛局使用 Client Host，默认 false */
    private readonly allowClientHostForRanked = false
  ) {}

  /**
   * 接收客户端上报的网络探测，并在所有在线真人上报齐后触发选举
   */
  public handleProbeReport(
    roomId: string,
    humanUserIds: string[],
    roomKind: "RANKED" | "FRIEND",
    report: NetProbeReport
  ): HostElectionResult | null {
    let rounds = this.probesByRoom.get(roomId);
    if (!rounds) {
      rounds = new Map();
      this.probesByRoom.set(roomId, rounds);
    }
    let round = rounds.get(report.probeRoundId);
    if (!round) {
      round = new Map();
      rounds.set(report.probeRoundId, round);
    }
    round.set(report.userId, report);

    // 比赛局默认不允许 Client Host
    if (roomKind === "RANKED" && !this.allowClientHostForRanked) {
      return this.assignServerHost(roomId, humanUserIds);
    }
    // 若只有 1 名真人（例如 1 真人 + 3 Bot），直接交由服务端或本地离线处理
    if (humanUserIds.length <= 1) {
      return this.assignServerHost(roomId, humanUserIds);
    }

    // 等待所有真人均上报本轮探测结果
    const allReported = humanUserIds.every((uid) => round!.has(uid));
    if (!allReported) return null;

    const result = this.electHost(roomId, humanUserIds, round);
    this.roomHosts.set(roomId, result);
    this.broadcastElection(humanUserIds, result);
    return result;
  }

  private assignServerHost(roomId: string, userIds: string[]): HostElectionResult {
    const epoch = (this.roomEpoch.get(roomId) ?? 0) + 1;
    this.roomEpoch.set(roomId, epoch);
    const result: HostElectionResult = {
      roomId,
      hostMode: "SERVER",
      hostUserId: null,
      playWsEndpoint: this.serverPlayWsEndpoint,
      epoch,
    };
    this.roomHosts.set(roomId, result);
    this.broadcastElection(userIds, result);
    return result;
  }

  /**
   * Client Host 选举打分：
   * 1. 所有真人必须使用 Android / iOS 客户端（Web 端不能担任 Host，也不参与 P2P 直连）
   * 2. 候选人必须能与其余所有真人直连（directCapable === true 且 rttMs < 120ms）
   * 3. 电量过低且未充电的移动设备剔除
   * 4. 综合最大延迟、总延迟与平台稳定性打分
   */
  public electHost(
    roomId: string,
    humanUserIds: string[],
    probes: Map<string, NetProbeReport>
  ): HostElectionResult {
    let bestUserId: string | null = null;
    let bestScore = -Infinity;

    // 只要有一名真人在 Web 端，就无法组建全员移动端的 P2P 星型拓扑
    const allMobile = humanUserIds.every((uid) => probes.get(uid)?.platform !== "WEB");
    const candidates = allMobile ? humanUserIds : [];

    for (const candidateId of candidates) {
      const p = probes.get(candidateId)!;
      if (p.natType === "SYMMETRIC") continue;
      if (!p.isCharging && p.batteryLevel < 15) continue;

      const others = humanUserIds.filter((id) => id !== candidateId);
      let maxRtt = 0;
      let sumRtt = 0;
      let canReachAll = true;

      for (const peerId of others) {
        const metric = p.peers.find((m) => m.targetUserId === peerId);
        if (!metric || !metric.directCapable || metric.rttMs >= HOST_ELECT_RTT_LIMIT_MS) {
          canReachAll = false;
          break;
        }
        maxRtt = Math.max(maxRtt, metric.rttMs);
        sumRtt += metric.rttMs;
      }
      if (!canReachAll) continue;

      const chargeBonus = p.isCharging ? 10 : 0;
      const score = 100 - maxRtt - 0.3 * sumRtt + chargeBonus;

      if (score > bestScore) {
        bestScore = score;
        bestUserId = candidateId;
      }
    }

    if (bestUserId) {
      const epoch = (this.roomEpoch.get(roomId) ?? 0) + 1;
      this.roomEpoch.set(roomId, epoch);
      return { roomId, hostMode: "CLIENT_P2P", hostUserId: bestUserId, epoch };
    }

    // 无法满足全员直连时，回退云端 Server Host
    return this.assignServerHost(roomId, humanUserIds);
  }

  /**
   * 转发 WebRTC SDP / ICE 信令给指定目标 Peer
   */
  public relayWebRtcSignal(msg: SignalEnvelope): void {
    if (!msg.toUserId) return;
    this.transport.sendToUser(msg.toUserId, { ...msg });
  }

  /**
   * 校验 Host 持有的纪元号是否为当前最新（围栏确认）。
   * 旧 Host 持有过期票据时返回 false，其后续消息将被拒绝。
   */
  public isCurrentEpoch(roomId: string, epoch: number): boolean {
    return this.roomEpoch.get(roomId) === epoch;
  }

  /**
   * 原 Client Host 掉线后的迁移入口：
   * 1. 广播迁移开始、冻结对局
   * 2. 要求剩余真人重新探测（不复用开局时的探测数据）
   * 3. 收集恢复数据并仲裁
   * 4. 重新选举新 Host（或回退 Server Host），纪元号 +1
   */
  public handleHostLost(roomId: string, lostUserId: string, remainingHumanUserIds: string[]): void {
    this.transport.broadcastRoom(roomId, {
      type: "HOST_MIGRATE_START",
      roomId,
      fromUserId: "GAME_CENTER",
      payload: { lostUserId },
    });
    // 开启新一轮探测；探测结果到齐后由 handleProbeReport 触发重新选举
    const probeRoundId = newProbeRoundId();
    this.transport.broadcastRoom(roomId, {
      type: "NET_REPROBE_REQ",
      roomId,
      fromUserId: "GAME_CENTER",
      payload: { probeRoundId, excludeUserIds: [lostUserId] },
    });
    // 迁移第二步：等待 RECOVERY_SHARE_REPORT 到齐后仲裁，再调用 electHost。
    // 恢复数据的格式与仲裁规则见《arch-net.md》第三节。
  }

  private broadcastElection(userIds: string[], result: HostElectionResult): void {
    for (const uid of userIds) {
      this.transport.sendToUser(uid, {
        type: "HOST_ELECT_NOTIFY",
        roomId: result.roomId,
        fromUserId: "GAME_CENTER",
        toUserId: uid,
        payload: result,
      });
    }
  }
}

function newProbeRoundId(): string {
  return crypto.randomUUID();
}
```

## 三、 客户端双模接入说明（WebSocket + WebRTC DataChannel）

客户端对局接入层封装为 `PlayCenterClientAdapter`，对外暴露统一的发送接口（`sendPlayCards`、`sendPass`、`sendToggleHostage`）与状态回调（`onViewUpdate`），内部根据 `HostElectionResult` 自动切换底层传输：

### 1. 三种接入路径

- **路径 A：本机成为 `CLIENT_P2P` Host（`hostUserId === myUserId`，仅 Android / iOS）**

  1. 本地实例化 `PlayCenterEngine` 并调用 `EVT_START_MATCH`。
  2. 为每个远程真人 `Peer` 创建 `RTCPeerConnection`，创建有序可靠通道 `pc.createDataChannel("play-center", { ordered: true })`，生成 `Offer` 通过 Game Center WebSocket 转发给 `Peer`，并接收对方的 `Answer` 与 `ICE Candidate`。
  3. 收到 `Peer` 通过 `DataChannel` 发来的操作请求后，**先校验请求来源座位与连接绑定座位一致**，再调用本地 `engine.dispatch(event)`；引擎产生的事件进入事件日志，由同步层按 `seq_no` 以**增量事件批量**推送给所有 Peer。
- **路径 B：作为 `CLIENT_P2P` Peer**

  1. 创建 `RTCPeerConnection`，监听 `ondatachannel` 获取名为 `"play-center"` 的通道；收到 `Host` 发来的 `Offer` 后创建 `Answer` 并互换 `ICE Candidate` 经 Game Center 转发。
  2. `DataChannel` 打开后，将本地操作封装为请求 JSON 通过 `channel.send(...)` 发给 `Host`；收到 `Host` 推送的增量事件或快照后，按 `(epoch, seqNo)` 规则应用并刷新视图。**Peer 不运行规则引擎，不校验操作合法性。**
- **路径 C：`SERVER` 模式（`hostMode === "SERVER"`）**

  1. 连接 `playWsEndpoint` 的对局 WebSocket，收发请求与增量事件的语义与 `DataChannel` 一致，由服务端 `PlayCenterEngine` 驱动。客户端角色与路径 B 相同。

### 2. 状态同步层（Host 侧）

Host 不再每处理一个事件就广播一次完整快照，而是维护一份**带序号的事件日志**，以增量方式同步：

```ts
/** Host 侧：事件日志 + 增量推送 */
export class HostEventLog {
  private events: Array<{ seqNo: number; payload: unknown }> = [];
  private epoch: number;
  private retentionLimit = 512; // 保留最近 512 条事件，超出后 Peer 只能走全量快照

  constructor(epoch: number) {
    this.epoch = epoch;
  }

  public append(payload: unknown): { epoch: number; seqNo: number } {
    const seqNo = this.events.length > 0 ? this.events[this.events.length - 1].seqNo + 1 : 1;
    this.events.push({ seqNo, payload });
    if (this.events.length > this.retentionLimit) this.events.shift();
    return { epoch: this.epoch, seqNo };
  }

  /** 取 (fromSeq, toSeq] 区间的事件；若已超出保留窗口返回 null，调用方应下发全量快照 */
  public range(fromSeq: number, toSeq: number): Array<{ seqNo: number; payload: unknown }> | null {
    if (this.events.length === 0) return null;
    const oldest = this.events[0].seqNo;
    if (fromSeq < oldest - 1) return null;
    return this.events.filter((e) => e.seqNo > fromSeq && e.seqNo <= toSeq);
  }
}
```

### 3. 客户端双模接入代码示例（TypeScript）

```ts
/**
 * 客户端 Play Center 双模接入适配器（WebSocket 信令 + WebRTC DataChannel / Server WS）
 */

import { MatchEvent, PlayCenterEngine, ViewSnapshot } from "./playCenter";

export interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

interface DownlinkMessage {
  kind: "EVENT_BATCH" | "VIEW_SNAPSHOT" | "ERROR";
  epoch: number;
  seqNo?: number;      // EVENT_BATCH 为本批最后一条序号；VIEW_SNAPSHOT 为快照序号
  events?: Array<{ seqNo: number; payload: unknown }>;
  snapshot?: ViewSnapshot;
  reason?: string;
}

export class PlayCenterClientAdapter {
  private engine: PlayCenterEngine | null = null;
  private eventLog: HostEventLog | null = null;
  private peerConnections = new Map<string, RTCPeerConnection>();
  private dataChannels = new Map<string, RTCDataChannel>();
  /** 连接绑定的座位：Peer 接入时由 Game Center 签发的会话票据确定，Host 不信任消息体中自报的 seatNo */
  private seatByUser = new Map<string, number>();
  private serverWs: WebSocket | null = null;
  private role: "HOST" | "PEER" | "SERVER_CLIENT" = "SERVER_CLIENT";
  // Peer 侧已应用状态
  private currentEpoch = 0;
  private appliedSeqNo = 0;

  constructor(
    private readonly myUserId: string,
    private readonly roomId: string,
    private readonly matchId: string,
    private readonly iceServers: IceServerConfig[],
    private readonly sendSignalToGameCenter: (msg: {
      type: "RTC_SDP" | "RTC_ICE";
      toUserId: string;
      payload: unknown;
    }) => void,
    private readonly onViewUpdate: (view: ViewSnapshot) => void
  ) {}

  /**
   * 收到 Game Center 的 HOST_ELECT_NOTIFY 后调用
   */
  public async applyHostElection(params: {
    hostMode: "SERVER" | "CLIENT_P2P";
    hostUserId: string | null;
    playWsEndpoint?: string;
    epoch: number;
    peerUserIds: string[];
    seatConfigs: Array<{ userId: string; seatNo: number; isBot: boolean; difficulty?: "EASY" | "MEDIUM" | "MASTER" }>;
  }): Promise<void> {
    this.cleanupConnections();
    this.currentEpoch = params.epoch;
    this.appliedSeqNo = 0;

    if (params.hostMode === "SERVER" && params.playWsEndpoint) {
      this.role = "SERVER_CLIENT";
      this.connectServerWs(params.playWsEndpoint);
      return;
    }

    if (params.hostMode === "CLIENT_P2P" && params.hostUserId === this.myUserId) {
      this.role = "HOST";
      this.engine = new PlayCenterEngine(this.matchId, this.roomId, params.seatConfigs);
      this.eventLog = new HostEventLog(params.epoch);
      for (const cfg of params.seatConfigs) {
        if (!cfg.isBot) this.seatByUser.set(cfg.userId, cfg.seatNo);
      }
      const initialEvents = this.engine.dispatch({ type: "EVT_START_MATCH" });
      this.flushEvents(initialEvents);

      for (const peerId of params.peerUserIds) {
        const pc = this.createPeerConnection(peerId);
        const dc = pc.createDataChannel("play-center", { ordered: true });
        this.bindDataChannel(peerId, dc);

        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        this.sendSignalToGameCenter({ type: "RTC_SDP", toUserId: peerId, payload: offer });
      }
    } else if (params.hostMode === "CLIENT_P2P" && params.hostUserId) {
      this.role = "PEER";
      this.createPeerConnection(params.hostUserId);
    }
  }

  /**
   * 处理 Game Center 转发来的 WebRTC SDP 或 ICE 信令
   */
  public async handleRtcSignal(fromUserId: string, type: "RTC_SDP" | "RTC_ICE", payload: unknown): Promise<void> {
    const pc = this.peerConnections.get(fromUserId) ?? this.createPeerConnection(fromUserId);

    if (type === "RTC_SDP") {
      const desc = payload as RTCSessionDescriptionInit;
      await pc.setRemoteDescription(new RTCSessionDescription(desc));
      if (desc.type === "offer") {
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        this.sendSignalToGameCenter({ type: "RTC_SDP", toUserId: fromUserId, payload: answer });
      }
    } else if (type === "RTC_ICE" && payload) {
      await pc.addIceCandidate(new RTCIceCandidate(payload as RTCIceCandidateInit));
    }
  }

  /**
   * 统一对外发送操作请求（出牌、过牌、进还贡、托管等）。
   * Peer 只负责发送；合法性由 Host 校验。
   */
  public sendRequest(event: MatchEvent): void {
    if (this.role === "HOST" && this.engine) {
      // 本机玩家（Host）的操作：直接交给引擎
      const events = this.engine.dispatch({ ...event, seatNo: this.engine.hostSeatNo });
      this.flushEvents(events);
      return;
    }
    const encoded = JSON.stringify({ kind: "REQUEST", event });
    if (this.role === "PEER") {
      for (const dc of this.dataChannels.values()) {
        if (dc.readyState === "open") dc.send(encoded);
      }
    } else if (this.role === "SERVER_CLIENT" && this.serverWs?.readyState === WebSocket.OPEN) {
      this.serverWs.send(encoded);
    }
  }

  private createPeerConnection(remoteUserId: string): RTCPeerConnection {
    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    this.peerConnections.set(remoteUserId, pc);
    pc.onicecandidate = (e) => {
      if (e.candidate) {
        this.sendSignalToGameCenter({ type: "RTC_ICE", toUserId: remoteUserId, payload: e.candidate.toJSON() });
      }
    };
    pc.ondatachannel = (e) => this.bindDataChannel(remoteUserId, e.channel);
    return pc;
  }

  private bindDataChannel(remoteUserId: string, dc: RTCDataChannel): void {
    this.dataChannels.set(remoteUserId, dc);

    dc.onopen = () => {
      if (this.role === "HOST" && this.engine) {
        // 新通道就绪后先下发全量脱敏快照，之后只推增量
        const seat = this.seatByUser.get(remoteUserId)!;
        this.sendToPeer(remoteUserId, {
          kind: "VIEW_SNAPSHOT",
          epoch: this.currentEpoch,
          seqNo: this.engine.lastSeqNo(),
          snapshot: this.engine.buildViewSnapshot(seat),
        });
      }
    };

    dc.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (this.role === "HOST") {
        if (msg.kind !== "REQUEST") return;
        // 围栏：只处理当前纪元的请求
        if (msg.epoch !== this.currentEpoch) return;
        const seat = this.seatByUser.get(remoteUserId);
        if (seat === undefined || msg.event.seatNo !== seat) {
          this.sendToPeer(remoteUserId, { kind: "ERROR", epoch: this.currentEpoch, reason: "SEAT_MISMATCH" });
          return;
        }
        const events = this.engine.dispatch(msg.event);
        this.flushEvents(events);
      } else if (this.role === "PEER") {
        this.applyDownlink(msg as DownlinkMessage);
      }
    };
  }

  /** Host：把引擎新产生的事件写入日志并增量广播 */
  private flushEvents(events: Array<{ payload: unknown }>): void {
    if (!this.eventLog) return;
    const batch = [];
    for (const e of events) {
      batch.push(this.eventLog.append(e.payload));
    }
    const payload = JSON.stringify({ kind: "EVENT_BATCH", epoch: this.currentEpoch, events: batch });
    for (const dc of this.dataChannels.values()) {
      if (dc.readyState === "open") dc.send(payload);
    }
  }

  /** Peer：按 (epoch, seqNo) 规则应用下行消息 */
  private applyDownlink(msg: DownlinkMessage): void {
    if (msg.epoch < this.currentEpoch) return;              // 旧纪元消息：丢弃
    if (msg.epoch > this.currentEpoch) {
      // 尚未完成迁移握手：暂存，等待 HOST_MIGRATE_COMPLETE_NOTIFY 更新 currentEpoch
      this.pendingByEpoch.set(msg.epoch, msg);
      return;
    }
    if (msg.kind === "VIEW_SNAPSHOT") {
      if (msg.seqNo! >= this.appliedSeqNo) {
        this.appliedSeqNo = msg.seqNo!;
        this.onViewUpdate(msg.snapshot!);
      }
      return;
    }
    if (msg.kind === "EVENT_BATCH") {
      const first = msg.events![0].seqNo;
      if (first > this.appliedSeqNo + 1) {
        this.requestGap(this.appliedSeqNo + 1, first - 1);
        return;
      }
      for (const e of msg.events!) {
        if (e.seqNo > this.appliedSeqNo) {
          this.appliedSeqNo = e.seqNo;
          this.onViewUpdate(this.applyEvent(e));
        }
      }
      return;
    }
    if (msg.kind === "ERROR") {
      this.onError?.(msg.reason ?? "REJECTED_BY_HOST");
    }
  }

  private onError: ((reason: string) => void) | null = null;
  private pendingByEpoch = new Map<number, DownlinkMessage>();

  private requestGap(fromSeq: number, toSeq: number): void {
    const payload = JSON.stringify({ kind: "GAP_REQ", epoch: this.currentEpoch, fromSeq, toSeq });
    for (const dc of this.dataChannels.values()) {
      if (dc.readyState === "open") dc.send(payload);
    }
  }

  private sendToPeer(remoteUserId: string, msg: DownlinkMessage): void {
    const dc = this.dataChannels.get(remoteUserId);
    if (dc?.readyState === "open") dc.send(JSON.stringify(msg));
  }

  private connectServerWs(endpoint: string): void {
    const ws = new WebSocket(endpoint);
    this.serverWs = ws;
    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data)) as DownlinkMessage;
      this.applyDownlink(msg);
    };
  }

  private cleanupConnections(): void {
    for (const dc of this.dataChannels.values()) dc.close();
    this.dataChannels.clear();
    for (const pc of this.peerConnections.values()) pc.close();
    this.peerConnections.clear();
    if (this.serverWs) {
      this.serverWs.close();
      this.serverWs = null;
    }
  }

  /** 收到 HOST_MIGRATE_COMPLETE_NOTIFY 后更新纪元，并应用暂存的新纪元消息 */
  public onMigrateComplete(newEpoch: number): void {
    this.currentEpoch = newEpoch;
    this.appliedSeqNo = 0;
    const pending = this.pendingByEpoch.get(newEpoch);
    this.pendingByEpoch.clear();
    if (pending) this.applyDownlink(pending);
  }

  /** 把一条增量事件应用到本地视图（Peer 侧仅做视图更新，不做规则校验） */
  private applyEvent(e: { seqNo: number; payload: unknown }): ViewSnapshot {
    // 具体实现：按事件类型更新本地视图缓存后返回
    return this.localView;
  }
  private localView!: ViewSnapshot;
}
```

## 四、 工程落地要点

- **端类型与 WebRTC 实现**：Web 端直接使用浏览器原生 WebRTC 作为 Peer；Android / iOS 端在 Capacitor 中使用**原生 WebRTC 桥接插件**（不依赖 WKWebView / WebView 内置的 WebRTC），以保证 DataChannel 在蜂窝网络与严格 NAT 下可用。详见《arch-platform.md》第三节。
- **NAT 穿透与 ICE 配置**：生产环境需在 `iceServers` 中配置 STUN 服务（用于公网地址反射）；若需要穿越严格 NAT，可配置 TURN 中继，但 TURN 中继延迟过高时应直接切换 `SERVER` 模式。
- **一致性**：`PlayCenterClientAdapter` 对上层暴露统一的事件与视图接口；无论底层是 DataChannel 还是 WebSocket，上层 UI 代码不感知差异。
