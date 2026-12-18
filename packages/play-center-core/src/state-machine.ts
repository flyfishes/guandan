/**
 * Play Center 状态机引擎（纯逻辑、确定性、可序列化）。
 * 对应 doc/playCenter-State-machine.md；规则裁定见 DECISIONS.md 第二节。
 *
 *  - 只在 Host 上运行，是全局唯一权威。
 *  - seqNo  ：对外广播事件序号（纪元内单调递增），仅用于同步。
 *  - turnSeq：轮次序号，每次轮到新座位 +1，用于拒绝迟到操作。
 *  - 调用方必须用“连接绑定的座位号”填充 seatNo，引擎只信任该值。
 */
import type {
  BotDifficulty,
  Card,
  DispatchResult,
  GameEvent,
  HandPattern,
  HostMode,
  MatchContext,
  MatchEvent,
  MatchState,
  RoundSettlement,
  RoundState,
  RuleConfig,
  SeatConfig,
  SeatMeta,
  Team,
} from "./types.js";
import { DEFAULT_RULE_CONFIG } from "./types.js";
import { canBeatPattern, evaluateHand } from "./evaluator.js";
import { createDeck, createRng } from "./deck.js";
import { assignDoubleTributeTargets, firstLeaderAfterTribute, getEligibleReturnCards, getEligibleTributeCards, isAntiTribute } from "./tribute.js";
import {
  decidePlayFromObservation,
  decideReturn,
  decideTribute,
  observeForBot,
  resolveBotParams,
  type BotDecision,
  type BotParams,
} from "./bot-engine.js";
import type { BotObservation } from "./bot-observation.js";

export { DEFAULT_RULE_CONFIG };

export const RejectCode = {
  STALE_TURN: "STALE_TURN",
  NOT_YOUR_TURN: "NOT_YOUR_TURN",
  INVALID_PATTERN: "INVALID_PATTERN",
  CANNOT_BEAT: "CANNOT_BEAT",
  NOT_IN_HAND: "NOT_IN_HAND",
  DUPLICATE_CARD: "DUPLICATE_CARD",
  ALREADY_FINISHED: "ALREADY_FINISHED",
  FREE_LEAD_CANNOT_PASS: "FREE_LEAD_CANNOT_PASS",
  INVALID_TRIBUTE: "INVALID_TRIBUTE",
  INVALID_RETURN: "INVALID_RETURN",
  WRONG_STATE: "WRONG_STATE",
  NO_SUCH_TASK: "NO_SUCH_TASK",
  NOT_ALLOWED: "NOT_ALLOWED",
} as const;

export interface EngineOptions {
  roomKind?: "FRIEND" | "RANKED";
  hostMode?: HostMode;
  rules?: Partial<RuleConfig>;
  /** Bot 决策随机源（默认使用种子化 RNG，保证可回放） */
  rng?: () => number;
  /**
   * 独立的 Bot 决策随机源（可选）。未提供时沿用 rng，保持历史行为；
   * 离线对弈场用它把“发牌随机”和“Bot 随机决策”解耦，保证复式发牌一致。
   */
  botRng?: () => number;
  /** 按座位覆盖 Bot 启发式参数（离线调参/对弈场使用，生产不传即为默认值） */
  botParams?: Readonly<Record<number, Partial<BotParams>>>;
  /** Bot 出牌决策观察回调（离线采集训练数据使用） */
  onBotDecision?: (trace: BotDecisionTrace) => void;
  /** 当前时间来源（用于 turnDeadlineMs），默认 Date.now */
  now?: () => number;
}

export interface BotDecisionTrace {
  seatNo: number;
  roundNo: number;
  levelRank: number;
  observation: BotObservation;
  decision: BotDecision;
}

export type RejectCodeType = (typeof RejectCode)[keyof typeof RejectCode];

export class PlayCenterEngine {
  private ctx: MatchContext;
  private readonly rules: RuleConfig;
  private outbox: GameEvent[] = [];
  private readonly rng: () => number;
  private readonly botRng: () => number;
  private readonly botParams: Readonly<Record<number, Partial<BotParams>>>;
  private readonly onBotDecision: ((trace: BotDecisionTrace) => void) | undefined;
  private readonly now: () => number;

  public constructor(
    matchId: string,
    roomId: string,
    playerConfigs: readonly SeatConfig[],
    options: EngineOptions = {},
  ) {
    this.rules = { ...DEFAULT_RULE_CONFIG, ...(options.rules ?? {}) };
    this.now = options.now ?? (() => Date.now());
    const seatMeta: Record<number, SeatMeta> = {};
    for (let i = 0; i < 4; i++) {
      const cfg = playerConfigs[i] ?? { userId: `bot_${i}`, isBot: true, difficulty: "MEDIUM" as BotDifficulty };
      seatMeta[i] = {
        seatNo: i,
        userId: cfg.userId,
        nickname: cfg.nickname ?? cfg.userId,
        team: (i % 2) as Team,
        isBot: cfg.isBot,
        botDifficulty: cfg.difficulty ?? "MEDIUM",
        isHostage: cfg.isBot,
        timeoutCount: 0,
        isOnline: true,
        rankTier: cfg.rankTier ?? null,
      };
    }
    const seed = Math.floor(Math.random() * 2 ** 31);
    this.rng = options.rng ?? createRng(seed);
    this.botRng = options.botRng ?? this.rng;
    this.botParams = options.botParams ?? {};
    this.onBotDecision = options.onBotDecision;
    this.ctx = {
      matchId,
      roomId,
      roomKind: options.roomKind ?? "FRIEND",
      hostMode: options.hostMode ?? "SERVER",
      epoch: 1,
      seqNo: 0,
      roundNo: 0,
      matchState: "MATCH_IDLE",
      teamLevels: [2, 2],
      attackTeam: null,
      failACount: [0, 0],
      roundState: "R_INIT",
      levelRank: 2,
      hands: { 0: [], 1: [], 2: [], 3: [] },
      finishedOrder: [],
      currentTurnSeat: 0,
      turnSeq: 0,
      turnDeadlineMs: null,
      lastTrickWinnerSeat: null,
      lastTrickPattern: null,
      consecutivePasses: 0,
      passedSeats: [],
      lastPlayedTypeBySeat: {},
      playedCards: [],
      tributeMode: "NONE",
      tributeTasks: [],
      seatMeta,
      lastSettlement: null,
      matchWinnerTeam: null,
      seed: 0,
      logs: [],
    };
  }

  // ==================== 只读访问 ====================

  public getSnapshot(): MatchContext {
    return structuredClone(this.ctx);
  }

  /** 内部直接引用（仅 Host 同步层使用，禁止外部修改） */
  public getContext(): Readonly<MatchContext> {
    return this.ctx;
  }

  /**
   * 校正当前回合的倒计时**显示值**（不改变实际超时判定规则）。
   * 用于 Bot/托管回合：让屏幕上的秒数与 Bot 实际出牌时刻一致（DECISIONS I82）。
   * 发出带 clockOverride 标记的 TURN_CHANGED，客户端据此覆盖同一回合的倒计时基线。
   */
  public overrideTurnClock(turnSeq: number, remainingMs: number): GameEvent[] {
    if (this.ctx.turnSeq !== turnSeq) return [];
    // 同时更新引擎上下文里的截止时间：这样快照/重连下发的 turnRemainingMs
    // 与 Bot 实际拟人化延迟一致，不会又退回整回合时限（DECISIONS I87）
    this.ctx.turnDeadlineMs = this.now() + remainingMs;
    this.emit("TURN_CHANGED", this.ctx.currentTurnSeat, {
      turnSeq,
      deadlineMs: this.ctx.turnDeadlineMs,
      remainingMs,
      phase: this.ctx.roundState,
      clockOverride: true,
    });
    const events = this.outbox.splice(0, this.outbox.length);
    return events;
  }

  public getRuleConfig(): RuleConfig {
    return { ...this.rules };
  }

  public get lastSeqNo(): number {
    return this.ctx.seqNo;
  }

  public get matchState(): MatchState {
    return this.ctx.matchState;
  }

  public get roundState(): RoundState {
    return this.ctx.roundState;
  }

  /** 当前是否轮到某个座位且该座位为真人未托管 */
  public isHumanTurn(seatNo: number): boolean {
    const m = this.ctx.seatMeta[seatNo];
    return !!m && this.ctx.currentTurnSeat === seatNo && !m.isBot && !m.isHostage;
  }

  // ==================== 事件入口 ====================

  /**
   * 投递事件。调用方必须保证事件中的 seatNo 来自连接绑定，而不是消息体自报。
   * 返回本次处理产生的对外增量事件。
   */
  public dispatch(event: MatchEvent): DispatchResult {
    const result = this.reduce(event);
    const events = this.takeOutbox();
    return { ok: result.ok, error: result.error, errorCode: result.errorCode, events };
  }

  private takeOutbox(): GameEvent[] {
    const out = this.outbox;
    this.outbox = [];
    return out;
  }

  private emit(kind: GameEvent["kind"], seatNo?: number, payload?: unknown): void {
    this.ctx.seqNo += 1;
    this.outbox.push({ seqNo: this.ctx.seqNo, kind, seatNo, payload });
  }

  /**
   * 拒绝事件只回给操作者，不进入广播事件日志，因此**不消耗** seqNo
   * （否则广播序号出现空洞，Peer 按“严格连续”规则会误判为缺口）。
   */
  private reject(code: RejectCodeType, message: string): DispatchResult {
    this.outbox.push({ seqNo: 0, kind: "REJECTED", payload: { code, reason: message, currentTurnSeq: this.ctx.turnSeq } });
    return { ok: false, error: message, errorCode: code, events: [] };
  }

  private log(message: string): void {
    this.ctx.logs.push(`[#${this.ctx.epoch}.${this.ctx.seqNo}|R${this.ctx.roundNo}|${this.ctx.roundState}] ${message}`);
    if (this.ctx.logs.length > 500) this.ctx.logs.splice(0, this.ctx.logs.length - 500);
  }

  // ==================== 状态转移 ====================

  private reduce(evt: MatchEvent): DispatchResult {
    switch (evt.type) {
      case "EVT_START_MATCH": {
        if (this.ctx.matchState !== "MATCH_IDLE") return this.reject("NOT_ALLOWED", "比赛已开始");
        this.ctx.matchState = "MATCH_ACTIVE";
        return this.startNewRound(1, evt.firstLeaderSeat, evt.seed);
      }
      case "EVT_START_NEXT_ROUND": {
        if (this.ctx.matchState !== "MATCH_ACTIVE") return this.reject("WRONG_STATE", "当前不在局间阶段");
        if (this.ctx.roundState !== "R_ROUND_OVER") return this.reject("WRONG_STATE", "当前不在局间结算阶段");
        return this.startNewRound(this.ctx.roundNo + 1, 0, evt.seed);
      }
      case "EVT_TOGGLE_HOSTAGE": {
        const meta = this.ctx.seatMeta[evt.seatNo];
        if (!meta) return this.reject("NOT_ALLOWED", "无效座位");
        if (meta.isBot) return this.reject("NOT_ALLOWED", "电脑玩家不支持托管切换");
        if (meta.isHostage === evt.enable) return { ok: true, events: [] };
        meta.isHostage = evt.enable;
        // 无论开启还是取消托管都清零超时计数：否则玩家取消托管后，再超时 1 次就会立刻被重新托管
        meta.timeoutCount = 0;
        this.emit("HOSTAGE_CHANGED", evt.seatNo, { enable: evt.enable, byPlayer: evt.byPlayer ?? false });
        this.log(`座位 ${evt.seatNo} 托管 -> ${evt.enable}`);
        return { ok: true, events: [] };
      }
      case "EVT_SET_ONLINE": {
        const meta = this.ctx.seatMeta[evt.seatNo];
        if (!meta) return this.reject("NOT_ALLOWED", "无效座位");
        meta.isOnline = evt.isOnline;
        return { ok: true, events: [] };
      }
      case "EVT_SET_NICKNAME": {
        const meta = this.ctx.seatMeta[evt.seatNo];
        if (!meta) return this.reject("NOT_ALLOWED", "无效座位");
        const name = evt.nickname.trim().slice(0, 12);
        if (!name) return this.reject("NOT_ALLOWED", "昵称不能为空");
        meta.nickname = name;
        this.emit("NICKNAME_CHANGED", evt.seatNo, { nickname: name });
        return { ok: true, events: [] };
      }
      case "EVT_HOST_LOST": {
        if (this.ctx.matchState !== "MATCH_ACTIVE") return this.reject("WRONG_STATE", "当前不在进行中状态");
        this.ctx.matchState = "MATCH_MIGRATING";
        this.log("Host 失联，进入迁移态");
        return { ok: true, events: [] };
      }
      case "EVT_MIGRATE_OK": {
        if (this.ctx.matchState !== "MATCH_MIGRATING") return this.reject("WRONG_STATE", "当前不在迁移态");
        const restored = structuredClone(evt.snapshot);
        restored.epoch += 1;
        restored.seqNo = 0;
        restored.matchState = "MATCH_ACTIVE";
        this.ctx = restored;
        this.log(`迁移完成，进入纪元 ${this.ctx.epoch}`);
        this.emit("ROUND_STARTED", undefined, { roundNo: this.ctx.roundNo, levelRank: this.ctx.levelRank, migrated: true });
        return { ok: true, events: [] };
      }
      case "EVT_BOT_STEP": {
        return this.runBotStep(evt.seatNo);
      }
      default:
        break;
    }

    // 轮次校验：带 turnSeq 的操作必须与当前轮次一致
    if ("turnSeq" in evt && evt.turnSeq !== this.ctx.turnSeq) {
      return this.reject("STALE_TURN", "轮次已变化，操作已过期");
    }

    switch (this.ctx.roundState) {
      case "R_TRIBUTE_WAIT":
        return this.handleSubmitTribute(evt);
      case "R_RETURN_TRIBUTE_WAIT":
        return this.handleSubmitReturnTribute(evt);
      case "R_PLAYING":
        return this.handlePlayingEvent(evt);
      default:
        return this.reject("WRONG_STATE", "当前状态不接受该操作");
    }
  }

  // ==================== 发牌与进贡资格 ====================

  private startNewRound(roundNo: number, firstLeaderSeat: number, seed?: number): DispatchResult {
    this.ctx.roundNo = roundNo;
    this.ctx.roundState = "R_DEALING";
    const activeTeam = this.ctx.attackTeam ?? 0;
    this.ctx.levelRank = this.ctx.teamLevels[activeTeam]!;

    const usedSeed = seed ?? Math.floor(this.rng() * 2 ** 31);
    this.ctx.seed = usedSeed;
    const deck = createDeck(this.ctx.levelRank, true, usedSeed);
    this.ctx.hands = {
      0: deck.slice(0, 27),
      1: deck.slice(27, 54),
      2: deck.slice(54, 81),
      3: deck.slice(81, 108),
    };
    this.ctx.finishedOrder = [];
    this.ctx.lastTrickWinnerSeat = null;
    this.ctx.lastTrickPattern = null;
    this.ctx.consecutivePasses = 0;
    this.ctx.passedSeats = [];
    this.ctx.lastPlayedTypeBySeat = {};
    this.ctx.playedCards = [];
    this.ctx.tributeTasks = [];
    this.ctx.tributeMode = "NONE";
    for (const s of [0, 1, 2, 3]) this.ctx.seatMeta[s]!.timeoutCount = 0;
    this.emit("ROUND_STARTED", undefined, { roundNo, levelRank: this.ctx.levelRank });
    this.log(`第 ${roundNo} 局开始，级牌=${this.ctx.levelRank}`);

    if (roundNo === 1) {
      this.ctx.roundState = "R_PLAYING";
      this.beginTurn(firstLeaderSeat);
      this.emit("DEAL_DONE", undefined, { roundNo });
      return { ok: true, events: [] };
    }

    this.ctx.roundState = "R_TRIBUTE_CHECK";
    const prev = this.ctx.lastSettlement!.finishedOrder;
    const [headSeat, secondSeat, thirdSeat, lastSeat] = prev as [number, number, number, number];
    const isDoubleDown = this.ctx.seatMeta[headSeat]!.team === this.ctx.seatMeta[secondSeat]!.team;

    if (isDoubleDown) {
      if (isAntiTribute(this.ctx.hands[lastSeat]!, this.ctx.hands[thirdSeat]!)) {
        this.ctx.tributeMode = "ANTI_TRIBUTE";
        this.ctx.roundState = "R_PLAYING";
        this.emit("ANTI_TRIBUTE", undefined, { mode: "DOUBLE", headSeat });
        this.beginTurn(headSeat);
        this.log("双下合计抓双大王，抗贡");
        return { ok: true, events: [] };
      }
      this.ctx.tributeMode = "DOUBLE";
      for (const s of [thirdSeat, lastSeat]) {
        this.ctx.tributeTasks.push({
          fromSeat: s,
          toSeat: null,
          tributedCard: null,
          returnedCard: null,
          eligibleTributeIds: getEligibleTributeCards(this.ctx.hands[s]!).map((c) => c.id),
        });
      }
    } else {
      if (isAntiTribute(this.ctx.hands[lastSeat]!, null)) {
        this.ctx.tributeMode = "ANTI_TRIBUTE";
        this.ctx.roundState = "R_PLAYING";
        this.emit("ANTI_TRIBUTE", undefined, { mode: "SINGLE", headSeat });
        this.beginTurn(headSeat);
        this.log("末游抓双大王，抗贡");
        return { ok: true, events: [] };
      }
      this.ctx.tributeMode = "SINGLE";
      this.ctx.tributeTasks.push({
        fromSeat: lastSeat,
        toSeat: null,
        tributedCard: null,
        returnedCard: null,
        eligibleTributeIds: getEligibleTributeCards(this.ctx.hands[lastSeat]!).map((c) => c.id),
      });
    }

    this.ctx.roundState = "R_TRIBUTE_WAIT";
    for (const t of this.ctx.tributeTasks) {
      this.emit("TRIBUTE_REQUIRED", t.fromSeat, { eligibleTributeIds: t.eligibleTributeIds });
    }
    this.emit("DEAL_DONE", undefined, { roundNo });
    // 进贡阶段：currentTurnSeat 指向第一个待进贡者，便于 UI 高亮与 Bot 步进
    this.advanceTributeTurn();
    return { ok: true, events: [] };
  }

  /** 进贡/还贡阶段：把 currentTurnSeat 推进到下一个待操作的座位 */
  private advanceTributeTurn(): void {
    const pending =
      this.ctx.roundState === "R_TRIBUTE_WAIT"
        ? this.ctx.tributeTasks.find((t) => !t.tributedCard)
        : this.ctx.tributeTasks.find((t) => t.toSeat !== null && !t.returnedCard);
    const next = pending ? (this.ctx.roundState === "R_TRIBUTE_WAIT" ? pending.fromSeat : pending.toSeat!) : null;
    if (next !== null) {
      this.ctx.currentTurnSeat = next;
      this.ctx.turnSeq += 1;
      const duration = this.rules.tributeTimeoutMs;
      this.ctx.turnDeadlineMs = this.now() + duration;
      this.emit("TURN_CHANGED", next, { turnSeq: this.ctx.turnSeq, deadlineMs: this.ctx.turnDeadlineMs, remainingMs: duration, phase: this.ctx.roundState });
    }
  }

  /** 设置当前轮到某座位并广播 TURN_CHANGED（含截止时间） */
  private beginTurn(seatNo: number, deadlineMs?: number | undefined): void {
    this.ctx.currentTurnSeat = seatNo;
    this.ctx.turnSeq += 1;
    // 连续超时的玩家，下一次等待时间按 2/3 递减（即每次减少 1/3），下限 5 秒；
    // 人工出牌后超时计数归零，恢复完整时限（DECISIONS.md I52）。
    const meta = this.ctx.seatMeta[seatNo]!;
    const factor = Math.pow(2 / 3, Math.min(meta.timeoutCount, 8));
    const duration = deadlineMs ?? Math.max(5_000, Math.round(this.rules.turnTimeoutMs * factor));
    this.ctx.turnDeadlineMs = this.now() + duration;
    // 始终携带当前阶段：客户端据此得知“还贡完成 → 进入行牌”等阶段切换（DECISIONS I50）
    this.emit("TURN_CHANGED", seatNo, {
      turnSeq: this.ctx.turnSeq,
      deadlineMs: this.ctx.turnDeadlineMs,
      remainingMs: duration,
      phase: this.ctx.roundState,
    });
  }

  // ==================== 进贡 / 还贡 ====================

  private handleSubmitTribute(evt: MatchEvent): DispatchResult {
    if (evt.type !== "EVT_SUBMIT_TRIBUTE") return this.reject("WRONG_STATE", "当前为进贡阶段");
    const task = this.ctx.tributeTasks.find((t) => t.fromSeat === evt.seatNo && !t.tributedCard);
    if (!task) return this.reject("NO_SUCH_TASK", "该座位无需进贡或已完成进贡");
    if (!task.eligibleTributeIds.includes(evt.cardId)) {
      return this.reject("INVALID_TRIBUTE", "必须进贡手中最大的合法牌（逢人配不可进贡）");
    }
    const card = this.removeCardFromHand(evt.seatNo, evt.cardId);
    if (!card) return this.reject("NOT_IN_HAND", "手牌中不存在该牌");
    task.tributedCard = card;
    // 携带完整牌面：贡方据此从手牌中精确移除该牌（仅靠 cardId 无法还原牌面用于校验与展示）
    this.emit("TRIBUTE_SUBMITTED", evt.seatNo, { cardId: card.id, card, weight: card.weight, rank: card.rank });
    this.log(`座位 ${evt.seatNo} 进贡 rank=${card.rank}`);

    if (!this.ctx.tributeTasks.every((t) => t.tributedCard !== null)) {
      this.advanceTributeTurn();
      return { ok: true, events: [] };
    }
    {
      this.assignTargets();
      this.ctx.roundState = "R_RETURN_TRIBUTE_WAIT";
      for (const t of this.ctx.tributeTasks) {
        this.ctx.hands[t.toSeat!]!.push(t.tributedCard!);
        const eligible = getEligibleReturnCards(this.ctx.hands[t.toSeat!]!);
        this.emit("RETURN_REQUIRED", t.toSeat!, {
          fromSeat: t.fromSeat,
          isFallback: eligible.isFallback,
          eligibleReturnIds: eligible.cards.map((c) => c.id),
        });
      }
      this.log("全员进贡完成，进入还贡阶段");
      this.advanceTributeTurn();
    }
    return { ok: true, events: [] };
  }

  private assignTargets(): void {
    const prev = this.ctx.lastSettlement!.finishedOrder;
    const headSeat = prev[0]!;
    const secondSeat = prev[1]!;
    if (this.ctx.tributeMode === "SINGLE") {
      this.ctx.tributeTasks[0]!.toSeat = headSeat;
      return;
    }
    const assigned = assignDoubleTributeTargets(
      headSeat,
      secondSeat,
      this.ctx.tributeTasks.map((t) => ({ fromSeat: t.fromSeat, card: t.tributedCard! })),
    );
    for (const a of assigned) {
      const t = this.ctx.tributeTasks.find((x) => x.fromSeat === a.fromSeat)!;
      t.toSeat = a.toSeat;
    }
  }

  private handleSubmitReturnTribute(evt: MatchEvent): DispatchResult {
    if (evt.type !== "EVT_SUBMIT_RETURN_TRIBUTE") return this.reject("WRONG_STATE", "当前为还贡阶段");
    const task = this.ctx.tributeTasks.find((t) => t.toSeat === evt.seatNo && !t.returnedCard);
    if (!task) return this.reject("NO_SUCH_TASK", "该座位无需还贡或已完成还贡");
    const card = this.ctx.hands[evt.seatNo]!.find((c) => c.id === evt.cardId);
    if (!card) return this.reject("NOT_IN_HAND", "手牌中不存在该牌");
    const eligible = getEligibleReturnCards(this.ctx.hands[evt.seatNo]!);
    if (!eligible.cards.some((c) => c.id === card.id)) {
      return this.reject(
        "INVALID_RETURN",
        eligible.isFallback ? "全手牌均大于 10，必须还最小的牌" : "还贡牌点数必须不超过 10 且不能为逢人配",
      );
    }

    this.removeCardFromHand(evt.seatNo, evt.cardId);
    task.returnedCard = card;
    this.ctx.hands[task.fromSeat]!.push(card);
    // 携带完整牌面：接收方据此把这张牌加入手牌，不依赖随后的快照补发
    this.emit("RETURN_SUBMITTED", evt.seatNo, { cardId: card.id, card, toSeat: task.fromSeat, rank: card.rank });
    this.log(`座位 ${evt.seatNo} 向座位 ${task.fromSeat} 还贡 rank=${card.rank}`);

    if (!this.ctx.tributeTasks.every((t) => t.returnedCard !== null)) {
      this.advanceTributeTurn();
      return { ok: true, events: [] };
    }
    {
      this.ctx.roundState = "R_PLAYING";
      this.ctx.lastTrickWinnerSeat = null;
      this.ctx.lastTrickPattern = null;
      this.ctx.consecutivePasses = 0;
      this.ctx.passedSeats = [];
      const headSeat = this.ctx.lastSettlement!.finishedOrder[0]!;
      const leader = firstLeaderAfterTribute(this.ctx.tributeMode as "SINGLE" | "DOUBLE", headSeat, this.ctx.tributeTasks);
      this.beginTurn(leader);
      this.log(`还贡完成，由座位 ${leader} 首出`);
    }
    return { ok: true, events: [] };
  }

  // ==================== 行牌 ====================

  private handlePlayingEvent(evt: MatchEvent, byTimeoutBot = false): DispatchResult {
    if (evt.type === "EVT_TURN_TIMEOUT") {
      if (evt.seatNo !== this.ctx.currentTurnSeat) return this.reject("NOT_YOUR_TURN", "尚未轮到该座位");
      const meta = this.ctx.seatMeta[evt.seatNo]!;
      meta.timeoutCount += 1;
      // 超时只由 Bot 代打本手，不自动进入托管（DECISIONS.md I46）。
      // 如需恢复“连续超时自动托管”，可把 autoHostageTimeoutCount 设为正整数；0 表示关闭。
      const autoLimit = this.rules.autoHostageTimeoutCount;
      if (autoLimit > 0 && meta.timeoutCount >= autoLimit && !meta.isHostage) {
        meta.isHostage = true;
        this.emit("HOSTAGE_CHANGED", evt.seatNo, { enable: true, byPlayer: false, auto: true });
      }
      this.emit("TIMEOUT", evt.seatNo, { timeoutCount: meta.timeoutCount, autoHostage: meta.isHostage });
      this.log(`座位 ${evt.seatNo} 操作超时（连续 ${meta.timeoutCount} 次）`);
      return this.runBotStep(evt.seatNo, true, true);
    }
    if (evt.type === "EVT_PLAY_CARDS") {
      if (evt.seatNo !== this.ctx.currentTurnSeat) return this.reject("NOT_YOUR_TURN", "尚未轮到该座位出牌");
      if (this.ctx.finishedOrder.includes(evt.seatNo)) return this.reject("ALREADY_FINISHED", "该玩家已出完手牌");

      const hand = this.ctx.hands[evt.seatNo]!;
      if (new Set(evt.cardIds).size !== evt.cardIds.length) return this.reject("DUPLICATE_CARD", "出牌包含重复牌");
      const selected: Card[] = [];
      for (const cid of evt.cardIds) {
        const found = hand.find((c) => c.id === cid);
        if (!found) return this.reject("NOT_IN_HAND", `手牌中无牌 id=${cid}`);
        selected.push(found);
      }
      const pattern = evaluateHand(selected, this.ctx.levelRank);
      if (pattern.type === "INVALID") return this.reject("INVALID_PATTERN", "非法的掼蛋牌型");

      const isFreeLead = this.ctx.lastTrickWinnerSeat === null || this.ctx.lastTrickWinnerSeat === evt.seatNo;
      const prevPattern = isFreeLead ? null : this.ctx.lastTrickPattern;
      if (!canBeatPattern(pattern, prevPattern)) return this.reject("CANNOT_BEAT", "出牌无法压制当前桌面牌型");

      // 自由出牌（桌面上没有需要压制的牌）即新一圈的开始，客户端据此清空桌面
      const isNewTrick = isFreeLead;
      for (const c of selected) this.removeCardFromHand(evt.seatNo, c.id);
      this.ctx.lastTrickPattern = pattern;
      this.ctx.lastTrickWinnerSeat = evt.seatNo;
      this.ctx.consecutivePasses = 0;
      this.ctx.passedSeats = [];
      this.ctx.lastPlayedTypeBySeat[evt.seatNo] = pattern.type;
      this.ctx.playedCards.push(...selected);
      // 超时由 Bot 代打时不重置超时计数（否则永远达不到自动托管阈值）
      if (!byTimeoutBot) this.ctx.seatMeta[evt.seatNo]!.timeoutCount = 0;
      this.emit("PLAYED", evt.seatNo, {
        pattern: { type: pattern.type, mainWeight: pattern.mainWeight, length: pattern.length },
        cards: selected,
        remainingCount: this.ctx.hands[evt.seatNo]!.length,
        isFinished: this.ctx.hands[evt.seatNo]!.length === 0,
        isNewTrick,
      });
      this.log(`座位 ${evt.seatNo} 出牌 [${pattern.type} w=${pattern.mainWeight}]，剩 ${this.ctx.hands[evt.seatNo]!.length}`);

      if (this.ctx.hands[evt.seatNo]!.length === 0) {
        this.ctx.finishedOrder.push(evt.seatNo);
        const partner = (evt.seatNo + 2) % 4;
        if (this.ctx.finishedOrder.length === 2 && this.ctx.finishedOrder[0] === partner) {
          return this.finishRoundByDoubleDown();
        }
        if (this.ctx.finishedOrder.length >= 3) {
          const remainingSeat = [0, 1, 2, 3].find((s) => !this.ctx.finishedOrder.includes(s))!;
          this.ctx.finishedOrder.push(remainingSeat);
          return this.settleRound();
        }
      }

      this.advanceTurnFrom(evt.seatNo);
      return { ok: true, events: [] };
    }
    if (evt.type === "EVT_PASS_TURN") {
      if (evt.seatNo !== this.ctx.currentTurnSeat) return this.reject("NOT_YOUR_TURN", "尚未轮到该座位");
      const winnerSeat = this.ctx.lastTrickWinnerSeat;
      const isFreeLead = winnerSeat === null || winnerSeat === evt.seatNo;
      if (isFreeLead) return this.reject("FREE_LEAD_CANNOT_PASS", "拥有自由出牌权时不能选择不出");

      this.ctx.consecutivePasses += 1;
      this.ctx.passedSeats.push(evt.seatNo);
      this.emit("PASSED", evt.seatNo);
      this.log(`座位 ${evt.seatNo} 不出`);

      const winnerFinished = this.ctx.finishedOrder.includes(winnerSeat!);
      // 仍未出完、且不是本轮最大牌持有者的玩家数量
      const waitingCount = [0, 1, 2, 3].filter((s) => !this.ctx.finishedOrder.includes(s) && s !== winnerSeat).length;
      if (this.ctx.consecutivePasses < waitingCount) {
        this.advanceTurnFrom(evt.seatNo);
        return { ok: true, events: [] };
      }

      this.ctx.lastTrickPattern = null;
      this.ctx.consecutivePasses = 0;
      this.ctx.passedSeats = [];
      if (winnerFinished) {
        // 接风：出完牌者的对家获得自由出牌权
        const partnerSeat = (winnerSeat! + 2) % 4;
        this.ctx.lastTrickWinnerSeat = partnerSeat;
        this.emit("JIEFENG", partnerSeat);
        this.log(`触发【接风】，座位 ${partnerSeat} 获得自由出牌权`);
        this.beginTurn(partnerSeat);
      } else {
        this.beginTurn(winnerSeat!);
      }
      return { ok: true, events: [] };
    }
    return this.reject("WRONG_STATE", "当前为出牌阶段");
  }

  private advanceTurnFrom(fromSeat: number): void {
    const next = this.findNextActiveSeat(fromSeat);
    this.beginTurn(next);
  }

  private findNextActiveSeat(fromSeat: number): number {
    for (let offset = 1; offset <= 4; offset++) {
      const candidate = (fromSeat + offset) % 4;
      if (!this.ctx.finishedOrder.includes(candidate)) return candidate;
    }
    return fromSeat;
  }

  // ==================== Bot 步进 ====================

  private runBotStep(targetSeat: number, force = false, byTimeout = false): DispatchResult {
    const meta = this.ctx.seatMeta[targetSeat];
    if (!meta) return this.reject("NOT_ALLOWED", "无效座位");
    if (!meta.isBot && !meta.isHostage && !force) {
      return this.reject("NOT_ALLOWED", "目标座位非 AI 或未开启托管");
    }
    const params = resolveBotParams(meta.botDifficulty, this.botParams[targetSeat]);
    if (this.ctx.roundState === "R_TRIBUTE_WAIT") {
      const task = this.ctx.tributeTasks.find((t) => t.fromSeat === targetSeat && !t.tributedCard);
      if (!task) return this.reject("NO_SUCH_TASK", "当前无需 AI 进贡");
      const card = decideTribute(this.ctx.hands[targetSeat]!, this.ctx.levelRank, params);
      return this.handleSubmitTribute({ type: "EVT_SUBMIT_TRIBUTE", seatNo: targetSeat, cardId: card.id, turnSeq: this.ctx.turnSeq });
    }
    if (this.ctx.roundState === "R_RETURN_TRIBUTE_WAIT") {
      const task = this.ctx.tributeTasks.find((t) => t.toSeat === targetSeat && !t.returnedCard);
      if (!task) return this.reject("NO_SUCH_TASK", "当前无需 AI 还贡");
      const card = decideReturn(this.ctx.hands[targetSeat]!, this.ctx.levelRank, params);
      return this.handleSubmitReturnTribute({ type: "EVT_SUBMIT_RETURN_TRIBUTE", seatNo: targetSeat, cardId: card.id, turnSeq: this.ctx.turnSeq });
    }
    if (this.ctx.roundState === "R_PLAYING") {
      if (targetSeat !== this.ctx.currentTurnSeat) return this.reject("NOT_YOUR_TURN", "尚未轮到该 AI 出牌");
      // 只把公开信息观察对象交给 AI（防作弊的结构性约束，DECISIONS I88）
      const observation = observeForBot(this.ctx, targetSeat);
      const decision = decidePlayFromObservation(observation, this.botRng, params);
      this.onBotDecision?.({
        seatNo: targetSeat,
        roundNo: this.ctx.roundNo,
        levelRank: this.ctx.levelRank,
        observation,
        decision,
      });
      return decision.isPass
        ? this.handlePlayingEvent({ type: "EVT_PASS_TURN", seatNo: targetSeat, turnSeq: this.ctx.turnSeq }, byTimeout)
        : this.handlePlayingEvent({ type: "EVT_PLAY_CARDS", seatNo: targetSeat, cardIds: decision.cardIds, turnSeq: this.ctx.turnSeq }, byTimeout);
    }
    return this.reject("WRONG_STATE", "当前状态不支持 AI 行动");
  }

  // ==================== 结算 ====================

  private finishRoundByDoubleDown(): DispatchResult {
    const remaining = [0, 1, 2, 3].filter((s) => !this.ctx.finishedOrder.includes(s));
    remaining.sort((a, b) => {
      const diff = this.ctx.hands[a]!.length - this.ctx.hands[b]!.length;
      return diff !== 0 ? diff : this.turnOrderIndex(a) - this.turnOrderIndex(b);
    });
    this.ctx.finishedOrder.push(...remaining);
    this.log("同队包揽头游与二游，本局提前结束（双下）");
    return this.settleRound();
  }

  /** 用于双下时三游/末游的同张数判定：按出牌顺序靠前者为三游 */
  private turnOrderIndex(seat: number): number {
    return (seat - this.ctx.currentTurnSeat + 4) % 4;
  }

  private settleRound(): DispatchResult {
    this.ctx.roundState = "R_ROUND_SETTLING";
    const order = [...this.ctx.finishedOrder];
    const winTeam = this.ctx.seatMeta[order[0]!]!.team;
    const secondTeam = this.ctx.seatMeta[order[1]!]!.team;
    const thirdTeam = this.ctx.seatMeta[order[2]!]!.team;

    let resultType: RoundSettlement["resultType"] = "LAST_PLACE_WIN";
    let levelGain = 1;
    if (winTeam === secondTeam) {
      resultType = "DOUBLE_DOWN";
      levelGain = 3;
    } else if (winTeam === thirdTeam) {
      resultType = "SINGLE_DOWN";
      levelGain = 2;
    }

    const nextLevels: [number, number] = [...this.ctx.teamLevels];
    const nextFailA: [number, number] = [...this.ctx.failACount];
    let passedA = false;
    let matchWinnerTeam: Team | null = null;

    // 过 A 判定：看头游队伍是否“正在打 A”（teamLevels === 14），与 attackTeam 无关
    const winnerIsPlayingA = this.ctx.teamLevels[winTeam] === 14;
    if (winnerIsPlayingA) {
      if (resultType === "DOUBLE_DOWN" || resultType === "SINGLE_DOWN") {
        passedA = true;
        matchWinnerTeam = winTeam;
      } else {
        // 头游 + 末游：赢了本局但未过 A
        nextFailA[winTeam] += 1;
        const limit = this.rules.passAFailLimit;
        if (limit !== null && nextFailA[winTeam] >= limit) {
          nextLevels[winTeam] = 2;
          nextFailA[winTeam] = 0;
        }
      }
    } else {
      // 必打 A 原则：最高停在 A
      nextLevels[winTeam] = Math.min(14, nextLevels[winTeam]! + levelGain);
      nextFailA[winTeam] = 0;
    }
    // 对方头游时，打 A 的一方失败次数清零
    if (!winnerIsPlayingA) {
      const other: Team = winTeam === 0 ? 1 : 0;
      if (this.ctx.teamLevels[other] === 14) nextFailA[other] = 0;
    }

    this.ctx.teamLevels = nextLevels;
    this.ctx.attackTeam = winTeam;
    this.ctx.failACount = nextFailA;

    const settlement: RoundSettlement = {
      roundNo: this.ctx.roundNo,
      settlementTime: this.now(),
      levelRank: this.ctx.levelRank,
      finishedOrder: order,
      winTeam,
      resultType,
      levelGain,
      passedA,
      matchWinnerTeam,
      nextTeamLevels: nextLevels,
      nextAttackTeam: winTeam,
      failACountAfter: nextFailA,
    };
    if (passedA) {
      this.ctx.matchWinnerTeam = winTeam;
      this.ctx.matchState = "MATCH_ENDED";
      this.ctx.roundState = "R_ROUND_OVER";
    } else {
      this.ctx.roundState = "R_ROUND_OVER";
    }
    this.ctx.lastSettlement = settlement;
    this.emit("ROUND_SETTLED", undefined, settlement);
    if (passedA) this.emit("MATCH_ENDED", undefined, { winnerTeam: winTeam });
    this.log(`第 ${this.ctx.roundNo} 局结算：名次=[${order.join(",")}]，${resultType} +${levelGain}，级别=[${nextLevels.join("/")}]，过A=${passedA}`);
    return { ok: true, events: [] };
  }

  private removeCardFromHand(seatNo: number, cardId: number): Card | null {
    const hand = this.ctx.hands[seatNo]!;
    const idx = hand.findIndex((c) => c.id === cardId);
    if (idx === -1) return null;
    return hand.splice(idx, 1)[0] ?? null;
  }
}
