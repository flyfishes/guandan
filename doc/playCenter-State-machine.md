以下是 **Play Center** 的完整状态机设计方案，覆盖从开局初始化、发牌、进贡/还贡/抗贡、行牌与接风、AI 托管与断线重连，到单局结算与整场“过 A”获胜的全生命周期。

该状态机设计为纯逻辑、事件驱动、可序列化快照（Snapshotable）的确定性状态机。它**只运行在 Host 上**（云端 `Server Host` 容器，或移动端 `Client Host` / 单机离线），是全局唯一权威；Peer 端不运行本状态机。

## 一、 状态机顶层架构与上下文（Context）

### 1. 主状态与子状态划分

为避免状态爆炸，将整场牌局（Match）与单局牌局（Round）拆分为**顶层比赛状态（MatchState）**与**局内行牌状态（RoundState）**：

- **顶层比赛状态（MatchState）**

  - `MATCH_IDLE`：未开局 / 房间准备中
  - `MATCH_ACTIVE`：整场对局进行中（维护双方当前级牌 `levelRank`、打 A 失败计数 `failACount`、历史战绩）
  - `MATCH_MIGRATING`：Host 断线切换中（冻结行牌倒计时，等待新 Host 接管或恢复快照）
  - `MATCH_ENDED`：某方成功“过 A”或房间解散，整场比赛结束
- **局内行牌状态（RoundState，位于 `MATCH_ACTIVE` 下）**

  - `R_INIT`：初始化牌库（108 张）、计算当前级牌与红桃“逢人配”
  - `R_DEALING`：洗牌与分发 27 张手牌（4 家共 108 张）
  - `R_TRIBUTE_CHECK`：第 2 局及以后判定进贡/抗贡资格与贡牌配对
  - `R_TRIBUTE_WAIT`：等待贡方提交进贡牌（含 AI 自动进贡与超时托管）
  - `R_RETURN_TRIBUTE_WAIT`：等待受贡方提交还贡牌（校验点数 ≤ 10，含 AI 自动还贡）
  - `R_PLAYING`：正常循环出牌阶段（内含 `TURN_WAITING` 等待当前座位操作、`JIEFENG_PENDING` 接风判定等子状态）
  - `R_ROUND_SETTLING`：单局结束，判定头/二/三/末游、计算升级（+3/+2/+1）与“过 A”判定
  - `R_ROUND_OVER`：单局结算展示完成，准备进入下一局或结束整场比赛

> `MATCH_MIGRATING` 是**顶层状态**，与 `roundState` 分开存储；迁移期间 `roundState` 保持不变，新 Host 接管后直接恢复到原 `roundState`。

### 2. 核心状态上下文（MatchContext）

```ts
interface MatchContext {
  matchId: string;
  roomId: string;
  hostMode: "SERVER" | "CLIENT_P2P" | "LOCAL_OFFLINE";
  epoch: number;            // 对局纪元号，由 Game Center 签发，每次 Host 迁移 +1
  seqNo: number;            // 当前纪元内的对局事件序号（每条对外广播的事件 +1）
  roundNo: number;          // 当前第几局（从 1 开始）

  // 级别与过 A 状态（队伍 0: 座位 0 & 2；队伍 1: 座位 1 & 3）
  teamLevels: [number, number]; // 初始 [2, 2]，最大 14（代表 A）
  attackTeam: 0 | 1 | null;     // 当前主攻方（上一局头游所属队伍）
  failACount: [number, number]; // 停留在 A 级但未能过 A 的连续次数

  // 当前局动态数据
  roundState: RoundState;
  matchState: MatchState;       // 顶层状态，独立于 roundState
  levelRank: number;            // 当前级牌（2..14）
  wildCardRank: number;         // 逢人配基础点数（等于 levelRank，花色为红桃=2）
  hands: Record<number, Card[]>; // seatNo (0..3) -> 手牌列表
  finishedOrder: number[];      // 本局已出完牌的座位顺序（[头游, 二游, 三游]）
  currentTurnSeat: number;      // 当前轮到出牌的座位号
  lastTrickWinnerSeat: number | null; // 本轮当前最大牌所属座位
  lastTrickPattern: HandPattern | null; // 本轮桌面压制牌型（null 表示自由出牌）
  consecutivePasses: number;    // 连续“不出”次数（达到 3 次则重置当前轮次）

  // 进贡与还贡上下文
  tributeState: {
    mode: "NONE" | "SINGLE" | "DOUBLE" | "ANTI_TRIBUTE";
    pendingGivers: number[];    // 待进贡座位列表
    tributeMap: Record<number, { toSeat: number; card: Card | null; returned: boolean }>;
    firstLeaderSeat: number | null; // 进还贡完成后本局首位出牌人
  };

  // 玩家与 AI 托管状态
  seatMeta: Record<number, {
    userId: string;
    isBot: boolean;
    botDifficulty: "EASY" | "MEDIUM" | "MASTER";
    isHostage: boolean;         // 是否处于托管状态（断线/超时/主动托管）
    timeoutCount: number;       // 连续出牌超时次数
    isOnline: boolean;
  }>;

  // 轮次控制
  turnSeq: number;              // 轮次序号：每次 currentTurnSeat 变化 +1，用于拒绝过期操作
  turnDeadlineMs: number;       // 当前操作截止时间戳
  turnRemainingMs: number;      // 当前操作剩余毫秒数（迁移时冻结保存）
}
```

### 3. `seqNo` 与 `turnSeq` 的区别

两者用途不同，**不可混用**：

| 字段 | 含义 | 变化时机 | 用途 |
| :--- | :--- | :--- | :--- |
| `seqNo` | 对局事件序号 | Host 每生成一条对外广播的事件 +1（纪元内从 1 开始） | Peer 追帧、缺口补发、快照比较 |
| `turnSeq` | 轮次序号 | 每次 `currentTurnSeat` 变化 +1 | 拒绝“上一轮迟到的操作”，与 `seqNo` 无关 |

操作请求必须携带 `turnSeq`，Host 只在 `event.turnSeq === ctx.turnSeq` 时接受；`seqNo` 只用于同步，不参与操作合法性判断。

## 二、 状态流转图

```text
 ┌──────────────────────────┐
 │ MATCH_IDLE               │
 └────────────┬─────────────┘
              │ EVT_MATCH_START
              ▼
 ┌────────────────────────────────────────────────────────────────────────────┐
 │ MATCH_ACTIVE                                                               │
 │                                                                            │
 │ ┌────────┐  EVT_DEAL_DONE   ┌───────────┐                                  │
 │ │ R_INIT │ ───────────────▶ │ R_DEALING │                                  │
 │ └───▲────┘                   └─────┬─────┘                                  │
 │     │                              │                                        │
 │     │      EVT_NEXT_ROUND          │ roundNo == 1                           │
 │     │ ◀────────────────────────────┤                                        │
 │     │                              │ roundNo > 1                           │
 │ ┌───┴──────────┐                   ▼                                        │
 │ │ R_ROUND_OVER │          ┌───────────────────┐                             │
 │ └───▲──────────┘          │ R_TRIBUTE_CHECK   │                             │
 │     │                     └─────┬───────┬─────┘                             │
 │     │      EVT_SETTLE_DONE      │       │ 抗贡/无需进贡                      │
 │ ┌───┴──────────────┐  需进贡    │       ▼                                    │
 │ │ R_ROUND_SETTLING │ ◀──────────┼─▶ (确定首出权)                             │
 │ └───▲──────────┘               │       │                                    │
 │     │                          ▼       │                                    │
 │     │                ┌──────────────────┐                                   │
 │     │                │ R_TRIBUTE_WAIT   │                                   │
 │     │                └────────┬─────────┘                                   │
 │     │                         │ 全员完成进贡                                 │
 │     │                         ▼                                             │
 │     │              ┌──────────────────────────┐                             │
 │     │              │ R_RETURN_TRIBUTE_WAIT    │                             │
 │     │              └────────┬─────────────────┘                             │
 │     │                       │ 全员完成还贡                                  │
 │     │                       ▼                                             │
 │     └───────────────┌───────────────────────────┐ ◀─────────────────────┘ │
 │ 3人出完手牌         │      R_PLAYING            │                           │
 │ 或双下提前结束      │   (出牌/接风/托管)         │                           │
 │                     └───────────┬──────────────┘                           │
 └─────────────────────────────────┼──────────────────────────────────────────┘
                                   │
          ┌────────────────────────┼───────────────────────────────┐
          │ EVT_HOST_LOST          │ EVT_PASS_A_SUCCESS            │ EVT_ROOM_ABORT
          ▼                        ▼                               ▼
 ┌───────────────────┐    ┌───────────────┐               ┌───────────────┐
 │ MATCH_MIGRATING   │    │  MATCH_ENDED  │               │  MATCH_ENDED  │
 └───────┬───────────┘    └───────────────┘               └───────────────┘
         │ EVT_MIGRATE_OK
         └──────────────▶ 恢复至 MATCH_ACTIVE（对应原 RoundState）
```

## 三、 核心状态转移表（事件驱动规则）

### 1. 发牌与进还贡状态转移

| **当前状态** | **触发事件** | **守卫条件（Guard）** | **目标状态** | **核心动作（Action）** |
| --- | --- | --- | --- | --- |
| `R_INIT` | `EVT_INIT_CARDS` | `roundNo >= 1` | `R_DEALING` | 生成 108 张牌；设置 `levelRank = teamLevels[attackTeam ?? 0]`；标记红桃 `levelRank` 为 `isWild = true`。 |
| `R_DEALING` | `EVT_DEAL_COMPLETE` | `roundNo === 1` | `R_PLAYING` | 洗牌并每人发 27 张；首局按定庄/翻牌规则设置 `currentTurnSeat` 与 `turnDeadlineMs`；下发初始手牌密文留存（见《arch-net.md》）。 |
| `R_DEALING` | `EVT_DEAL_COMPLETE` | `roundNo > 1` | `R_TRIBUTE_CHECK` | 洗牌并每人发 27 张；进入进贡资格检查。 |
| `R_TRIBUTE_CHECK` | `EVT_TRIBUTE_EVALUATED` | 满足抗贡条件（单下末游双大王 / 双下两家合计双大王） | `R_PLAYING` | 设 `mode = "ANTI_TRIBUTE"`，`currentTurnSeat = 上局头游`，广播抗贡特效并开始出牌。 |
| `R_TRIBUTE_CHECK` | `EVT_TRIBUTE_EVALUATED` | 需进贡且未抗贡 | `R_TRIBUTE_WAIT` | 按单下/双下规则建立 `tributeMap`，锁定贡方合法最大牌（排除逢人配），启动进贡倒计时。 |
| `R_TRIBUTE_WAIT` | `EVT_SUBMIT_TRIBUTE` | 牌合法且所有贡方均已提交 | `R_RETURN_TRIBUTE_WAIT` | 将进贡牌移交受贡方手牌；锁定受贡方可选还贡牌（点数 ≤ 10 且非逢人配；全手牌均大于 10 时允许选择任意牌中的最小牌），启动还贡倒计时。 |
| `R_RETURN_TRIBUTE_WAIT` | `EVT_SUBMIT_RETURN` | 还贡牌合法且所有受贡方均已还贡 | `R_PLAYING` | 将还贡牌移交贡方手牌；按规则设置 `currentTurnSeat`（单下末游先出；双下进贡牌大者先出，同大则头游下家先出）。 |

**双下进贡的配对规则**：两张贡牌中较大的给头游、较小的给二游；点数相同时按顺时针方向进贡（在逆时针行牌顺序下，等价于头游的上家向头游进贡，头游的下家向二游进贡），并由**头游的下家**先出牌。配对在**两张贡牌都提交后**才确定，不能在提交前预先锁定。

### 2. 行牌、接风与结算状态转移

| **当前状态** | **触发事件** | **守卫条件（Guard）** | **目标状态** | **核心动作（Action）** |
| --- | --- | --- | --- | --- |
| `R_PLAYING` | `EVT_PLAY_CARDS` | 出牌合法且能压制 `lastTrickPattern`（或当前为自由出牌） | `R_PLAYING` | 从手牌移除对应牌；更新 `lastTrickPattern` 与 `lastTrickWinnerSeat`；`consecutivePasses = 0`；若本手牌出完手牌，追加至 `finishedOrder`。 |
| `R_PLAYING` | `EVT_PLAY_CARDS` | 刚出完手牌且同队队友已在 `finishedOrder` 中（达成**双下**） | `R_ROUND_SETTLING` | 本局**立即结束**：剩余两家中手牌少者为三游、多者为末游；张数相同则按出牌顺序，先出牌者为三游。进入单局结算。 |
| `R_PLAYING` | `EVT_PASS_TURN` | 当前非自由出牌（`lastTrickPattern !== null`） | `R_PLAYING` | `consecutivePasses += 1`；若其余未出完玩家均已不出：检查 `lastTrickWinnerSeat` 是否**已出完手牌**——若已出完，触发**接风**，将自由出牌权交给其**对家** `(seat + 2) % 4`；否则由 `lastTrickWinnerSeat` 自由出牌。 |
| `R_PLAYING` | `EVT_TURN_TIMEOUT` | 当前倒计时到达且 `currentTurnSeat` 未操作 | `R_PLAYING` | `timeoutCount += 1`；立即调用 Bot 决策器代为出牌/过牌；若 `timeoutCount >= 2` 则开启 `isHostage = true`。 |
| `R_PLAYING` | `EVT_PLAYER_FINISHED_3RD` | `finishedOrder.length === 3`（三家出完） | `R_ROUND_SETTLING` | 自动将剩余最后 1 名玩家归为**末游**，进入单局结算。 |
| `R_ROUND_SETTLING` | `EVT_CALC_SETTLEMENT` | 名次已齐全 | `R_ROUND_OVER` 或 `MATCH_ENDED` | 判定头游所属队伍 `winTeam`；按双下（+3）、单下（+2）、末游垫底（+1）计算升级；若 `levelRank === 14`（A 级）：仅当头游属于打 A 方且其搭档不是末游时过 A，转入 `MATCH_ENDED`；否则更新 `teamLevels` 与 `failACount` 后进入 `R_ROUND_OVER`。 |

**关于“接风”的说明**：接风只发生在头游或二游出完最后一手、且其余各家均不出之后。此时若对家也已出完手牌，说明同队已包揽头游与二游，本局已在“双下提前结束”分支中结束，因此接风的目标始终是一个仍在行牌中的队友，不存在“把出牌权交给对手”的情况。

## 四、 关键边界与并发控制机制

### 1. 出牌与超时的原子竞态锁（Turn Mutex）

在 `R_PLAYING` 状态下，玩家手动提交 `EVT_PLAY_CARDS` / `EVT_PASS_TURN` 与 Host 定时器触发 `EVT_TURN_TIMEOUT` 可能在同一毫秒发生：

- 状态机内部维护单调递增的 `turnSeq`（每轮出牌变更 `turnSeq + 1`）。
- 任何操作请求或定时器事件必须携带 `turnSeq`；状态机在单线程队列中串行处理事件，**仅当 `event.turnSeq === ctx.turnSeq` 时生效**，过期事件直接丢弃，彻底避免“超时刚托管出牌，玩家卡顿发来的迟到出牌又被执行”的并发错乱。

### 2. 托管状态切换的无缝衔接

- **开启托管（主动点击 / 断线 / 超时）**：设置 `seatMeta[seat].isHostage = true`，若当前正轮到该座位（`currentTurnSeat === seat`），立即触发一次 `BotEngine.decideMove()`，无需等待完整倒计时。
- **取消托管（玩家点击“取消托管”或重连恢复）**：设置 `seatMeta[seat].isHostage = false`、`timeoutCount = 0`，保留当前 `turnRemainingMs` 剩余时间，将操作权交还玩家。

**超时与托管参数**（统一以此为准）：

| 参数 | 默认值 | 可配置范围（好友房） | 说明 |
| :--- | :--- | :--- | :--- |
| 单手出牌时限 | 30 秒 | 10 ~ 60 秒 | 超时由 Bot 代为出牌（能压则压最小牌，否则过牌） |
| 进贡 / 还贡时限 | 15 秒 | 10 ~ 30 秒 | 超时由 Bot 代为进贡/还贡 |
| 连续超时自动托管阈值 | 2 次 | 固定 | 连续超时达到该次数后自动开启托管，玩家可手动取消 |

### 3. Host 断线迁移与快照回放

- 当 `MATCH_ACTIVE` 收到 `EVT_HOST_LOST` 时，`matchState` 进入 `MATCH_MIGRATING`（`roundState` 不变），暂停 `turnDeadlineMs` 倒计时并记录剩余时长 `turnRemainingMs`。
- Game Center 重新探测剩余真人的连通性、收集并仲裁恢复数据后，签发新的纪元号（`epoch + 1`）。新 Host 或云端 `Server Host` 加载权威 `MatchContext`（恢复数据格式见《arch-net.md》第三节），重新计算 `turnDeadlineMs = now() + turnRemainingMs`，广播 `PC_GAME_SNAPSHOT` 后恢复 `matchState = MATCH_ACTIVE` 与原 `roundState`。
- 旧 Host 持有的旧纪元票据失效，其后续消息被围栏拒绝；旧 Host 以 Peer 身份重新加入。

## 五、 核心状态机类结构参考（TypeScript）

```ts
export type MatchEvent =
  | { type: "EVT_MATCH_START"; levelRank?: number }
  | { type: "EVT_START_NEXT_ROUND" }
  | { type: "EVT_SUBMIT_TRIBUTE"; seatNo: number; cardId: number; turnSeq: number }
  | { type: "EVT_SUBMIT_RETURN"; seatNo: number; cardId: number; turnSeq: number }
  | { type: "EVT_PLAY_CARDS"; seatNo: number; cardIds: number[]; turnSeq: number }
  | { type: "EVT_PASS_TURN"; seatNo: number; turnSeq: number }
  | { type: "EVT_TURN_TIMEOUT"; seatNo: number; turnSeq: number }
  | { type: "EVT_TOGGLE_HOSTAGE"; seatNo: number; enable: boolean }
  | { type: "EVT_HOST_LOST" }
  | { type: "EVT_MIGRATE_OK"; snapshot: MatchContext };

export class PlayCenterStateMachine {
  private ctx: MatchContext;
  private queue: MatchEvent[] = [];
  private processing = false;
  /** 待广播的增量事件（由同步层取出并按 seqNo 推送） */
  private outbox: Array<{ seqNo: number; payload: unknown }> = [];

  constructor(initialContext: MatchContext) {
    this.ctx = initialContext;
  }

  // 外部统一投递事件入口（串行队列保证强一致性）
  public dispatch(event: MatchEvent): void {
    this.queue.push(event);
    if (!this.processing) this.drainQueue();
  }

  private drainQueue(): void {
    this.processing = true;
    try {
      while (this.queue.length > 0) {
        const evt = this.queue.shift()!;
        this.reduce(evt);
      }
    } finally {
      this.processing = false;
    }
  }

  /** 只有对外广播的事件才消耗序号；内部派生事件（如 Bot 代打）不额外占用序号 */
  private emit(payload: unknown): void {
    this.ctx.seqNo += 1;
    this.outbox.push({ seqNo: this.ctx.seqNo, payload });
  }

  private reduce(evt: MatchEvent): void {
    // 1. 优先处理主机迁移与托管切换（跨状态生效）
    if (evt.type === "EVT_HOST_LOST") {
      this.ctx.matchState = "MATCH_MIGRATING";
      this.emit({ kind: "HOST_LOST" });
      return;
    }
    if (evt.type === "EVT_MIGRATE_OK") {
      const restored = { ...evt.snapshot, seqNo: 0 }; // 新纪元内序号从 0 重新开始
      this.ctx = restored;
      this.ctx.epoch += 1;
      this.ctx.matchState = "MATCH_ACTIVE";
      this.emit({ kind: "MIGRATE_OK", epoch: this.ctx.epoch });
      return;
    }
    if (evt.type === "EVT_TOGGLE_HOSTAGE") {
      const meta = this.ctx.seatMeta[evt.seatNo];
      if (meta) {
        meta.isHostage = evt.enable;
        if (evt.enable) meta.timeoutCount = 0;
        this.emit({ kind: "HOSTAGE_CHANGED", seatNo: evt.seatNo, enable: evt.enable });
      }
      return;
    }
    // 2. 校验轮次序号，防止过期/重复操作
    if ("turnSeq" in evt && evt.turnSeq !== this.ctx.turnSeq) {
      this.emit({ kind: "REJECTED", reason: "STALE_TURN" });
      return;
    }
    // 3. 按当前局状态分发转移逻辑
    switch (this.ctx.roundState) {
      case "R_PLAYING":
        this.handlePlayingEvent(evt);
        break;
      case "R_TRIBUTE_WAIT":
        this.handleTributeEvent(evt);
        break;
      case "R_RETURN_TRIBUTE_WAIT":
        this.handleReturnTributeEvent(evt);
        break;
      default:
        break;
    }
  }

  private handlePlayingEvent(_evt: MatchEvent): void {
    // 具体调用牌型校验器、出牌移除、接风判定与结算检查
  }

  private handleTributeEvent(_evt: MatchEvent): void {
    // 具体校验贡牌（禁红桃级牌、须为最大牌）并推进至还贡
  }

  private handleReturnTributeEvent(_evt: MatchEvent): void {
    // 具体校验还贡牌（牌点 <= 10；全大牌时还最小牌）并确定首出座位进入 R_PLAYING
  }

  /** 同步层调用：取出待广播的增量事件 */
  public takeOutbox(): Array<{ seqNo: number; payload: unknown }> {
    const out = this.outbox;
    this.outbox = [];
    return out;
  }

  public getSnapshot(): MatchContext {
    return structuredClone(this.ctx);
  }
}
```

## 六、 Peer 端职责边界

Peer 端（Web 端以及未被选为 Host 的移动端）**不运行本状态机**，也不做状态矛盾阻断或作弊裁决。Peer 只负责：

1. **渲染脱敏视图**：按 Host 下发的增量事件与检查点快照更新界面。
2. **发送操作请求**：把玩家的出牌、过牌、进贡、还贡、托管等操作发送给 Host。

操作被 Host 拒绝时（`PC_ERROR_NOTIFY`），Peer 仅提示并按最新权威状态刷新视图。合法性校验与作弊判定统一由 Server Host 或 Client Host 负责；战后仅由 Game Center 做统计与录像存证。
