/**
 * RoomRunner：封装 PlayCenterEngine + 出牌超时 / AI 拟人化延迟调度 + 增量事件推送 + 断线追帧。
 *
 * 传输无关：WebSocket 层通过 RoomTransport 注入；测试中可用内存实现。
 */
import type {
  ErrorNotify,
  EventBatchDto,
  GameEventDto,
  HostageToggleReq,
  MsgType,
  PlayCardsReq,
  TributeReq,
  ViewSnapshot,
} from "@guandan/protocol";
import { MsgType as MT } from "@guandan/protocol";
import type { GameEvent, MatchContext, SeatConfig } from "@guandan/play-center-core";
import { enumerateLegalMoves, rankHints, PlayCenterEngine } from "@guandan/play-center-core";
import { EventLog } from "./event-log.js";
import { ReplayRecorder, type ReplayPlayer } from "./replay.js";
import { buildViewSnapshot, toPatternDto } from "./view-snapshot.js";

/** 传输层抽象：把下行消息交给网络层 */
export interface RoomTransport {
  sendToSeat(seatNo: number, msgType: MsgType, payload: unknown, seqNo?: number): void;
}

export interface RoomRunnerOptions {
  matchId: string;
  roomId: string;
  roomKind: "FRIEND" | "RANKED";
  seats: readonly SeatConfig[];
  ruleConfig?: Partial<{ passAFailLimit: number | null; turnTimeoutMs: number; tributeTimeoutMs: number }>;
  epoch?: number;
  /** Bot 拟人化延迟范围（毫秒） */
  botDelayMs?: [number, number];
  /** 可注入调度器（测试用假时钟） */
  setTimeoutFn?: (cb: () => void, ms: number) => unknown;
  clearTimeoutFn?: (h: unknown) => void;
  now?: () => number;
  /** 对局结束回调（由 Game Center 落库） */
  onMatchEnded?: (summary: MatchEndedSummary) => void;
  onSeatOffline?: (seatNo: number) => void;
}

export interface MatchEndedSummary {
  matchId: string;
  roomId: string;
  roomKind: "FRIEND" | "RANKED";
  winnerTeam: 0 | 1;
  teamLevels: [number, number];
  roundNo: number;
  players: ReplayPlayer[];
  replay: ReturnType<ReplayRecorder["finalize"]>;
}

interface PendingTimer {
  kind: "turn" | "bot";
  turnSeq: number;
  handle: unknown;
}

export class RoomRunner {
  public readonly engine: PlayCenterEngine;
  private readonly log: EventLog;
  private readonly replay: ReplayRecorder;
  private readonly transport: RoomTransport;
  private readonly timers = new Map<string, PendingTimer>();
  private readonly setTimeoutFn: (cb: () => void, ms: number) => unknown;
  private readonly clearTimeoutFn: (h: unknown) => void;
  private readonly now: () => number;
  private readonly botDelay: [number, number];
  private readonly opts: RoomRunnerOptions;
  private ended = false;
  /** 每个座位已处理过的 msgId（幂等去重） */
  private readonly seenMsgIds = new Map<number, Set<string>>();
  /** 已结束的回放 */
  public matchEndedSummary: MatchEndedSummary | null = null;

  public constructor(transport: RoomTransport, opts: RoomRunnerOptions) {
    this.opts = opts;
    this.transport = transport;
    this.engine = new PlayCenterEngine(opts.matchId, opts.roomId, opts.seats, {
      roomKind: opts.roomKind,
      rules: opts.ruleConfig,
      now: opts.now,
    });
    this.log = new EventLog(opts.epoch ?? 1);
    this.replay = new ReplayRecorder(
      opts.matchId,
      opts.roomKind,
      opts.seats.map((s, i) => ({
        userId: s.userId,
        nickname: s.nickname ?? s.userId,
        seatNo: i,
        team: (i % 2) as 0 | 1,
        isBot: s.isBot,
      })),
    );
    this.setTimeoutFn = opts.setTimeoutFn ?? ((cb, ms) => setTimeout(cb, ms));
    this.clearTimeoutFn = opts.clearTimeoutFn ?? ((h) => clearTimeout(h as NodeJS.Timeout));
    this.now = opts.now ?? (() => Date.now());
    this.botDelay = opts.botDelayMs ?? [800, 2200];
  }

  // ==================== 生命周期 ====================

  public start(firstLeaderSeat: number): void {
    const r = this.engine.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat });
    this.flush(r.events);
    this.afterStateChange(r.events);
  }

  public destroy(): void {
    for (const t of this.timers.values()) this.clearTimeoutFn(t.handle);
    this.timers.clear();
  }

  public get isEnded(): boolean {
    return this.ended;
  }

  public get seatCount(): number {
    return 4;
  }

  /** 测试/运维用：强制结束（不再接受行牌请求） */
  public forceEnd(): void {
    this.ended = true;
    this.clearAllTimers();
  }

  /** 座位号 -> userId */
  public seatUser(seatNo: number): string {
    return this.opts.seats[seatNo]!.userId;
  }

  // ==================== 加入 / 追帧 ====================

  /**
   * 玩家（重新）加入：按 (epoch, seqNo) 规则补发增量或下发全量快照。
   */
  public joinSession(seatNo: number, lastEpoch?: number, lastSeqNo?: number): { snapshot: ViewSnapshot; replayed: GameEventDto[] } {
    const ctx = this.engine.getContext();
    const snapshot = buildViewSnapshot(ctx, seatNo, this.engine.getRuleConfig(), this.now());
    let replayed: GameEventDto[] = [];
    if (lastEpoch === ctx.epoch && typeof lastSeqNo === "number") {
      const missed = this.log.since(lastSeqNo);
      if (missed) replayed = missed.map(toGameEventDto);
    }
    this.engine.dispatch({ type: "EVT_SET_ONLINE", seatNo, isOnline: true });
    return { snapshot, replayed };
  }

  /** 玩家改名：同步到进行中的对局并广播 NICKNAME_CHANGED */
  public setNickname(seatNo: number, nickname: string): void {
    const r = this.engine.dispatch({ type: "EVT_SET_NICKNAME", seatNo, nickname });
    if (r.ok) this.flush(r.events);
  }

  public markOffline(seatNo: number): void {
    this.engine.dispatch({ type: "EVT_SET_ONLINE", seatNo, isOnline: false });
    this.opts.onSeatOffline?.(seatNo);
  }

  public handleGap(seatNo: number, fromSeq: number, toSeq: number): void {
    const events = this.log.range(fromSeq, toSeq);
    if (events === null) {
      this.sendSnapshot(seatNo);
      return;
    }
    if (events.length === 0) return;
    this.transport.sendToSeat(seatNo, MT.PC_EVENT_BATCH, makeBatch(events), events[events.length - 1]!.seqNo);
  }

  public handleResync(seatNo: number): void {
    this.sendSnapshot(seatNo);
  }

  public buildSnapshot(seatNo: number): ViewSnapshot {
    return buildViewSnapshot(this.engine.getContext(), seatNo, this.engine.getRuleConfig(), this.now());
  }

  // ==================== 玩家操作 ====================

  /**
   * 处理 Peer 请求。seatNo 来自连接绑定；msgId 用于幂等。
   */
  public handleRequest(seatNo: number, msgType: MsgType, payload: unknown, msgId?: string): void {
    if (this.ended && msgType !== MT.PC_JOIN_SESSION_REQ) return;
    if (msgId) {
      const seen = this.seenMsgIds.get(seatNo) ?? new Set<string>();
      if (seen.has(msgId)) return;
      seen.add(msgId);
      if (seen.size > 500) {
        const it = seen.values();
        for (let i = 0; i < 250; i++) it.next();
      }
      this.seenMsgIds.set(seatNo, seen);
    }
    const ctx = this.engine.getContext();
    switch (msgType) {
      case MT.PC_PLAY_CARDS_REQ: {
        const p = payload as PlayCardsReq;
        if (p.turnSeq !== ctx.turnSeq) {
          this.sendError(seatNo, "STALE_TURN", "轮次已变化，操作已过期", ctx.turnSeq);
          return;
        }
        if (p.isPass) {
          this.apply({ type: "EVT_PASS_TURN", seatNo, turnSeq: p.turnSeq }, seatNo);
        } else {
          this.apply({ type: "EVT_PLAY_CARDS", seatNo, cardIds: p.cardIds, turnSeq: p.turnSeq }, seatNo);
        }
        return;
      }
      case MT.PC_TRIBUTE_REQ: {
        const p = payload as TributeReq;
        this.apply({ type: "EVT_SUBMIT_TRIBUTE", seatNo, cardId: p.cardId, turnSeq: p.turnSeq }, seatNo);
        return;
      }
      case MT.PC_RETURN_TRIBUTE_REQ: {
        const p = payload as TributeReq;
        this.apply({ type: "EVT_SUBMIT_RETURN_TRIBUTE", seatNo, cardId: p.cardId, turnSeq: p.turnSeq }, seatNo);
        return;
      }
      case MT.PC_HOSTAGE_TOGGLE_REQ: {
        const p = payload as HostageToggleReq;
        const r = this.engine.dispatch({ type: "EVT_TOGGLE_HOSTAGE", seatNo, enable: p.enable, byPlayer: true });
        this.flush(r.events);
        if (!r.ok) {
          this.sendError(seatNo, r.errorCode ?? "NOT_ALLOWED", r.error ?? "托管切换失败");
          return;
        }
        const ctx = this.engine.getContext();
        // 开启托管且正轮到该座位：立即由 Bot 行动（状态机文档 四.2），无需等待倒计时。
        // 注意：此处必须“只”调度这一个立即执行的定时器，不能再走 afterStateChange 的通用调度，
        // 否则会同时存在两个 Bot 定时器并导致 Bot 连续出两次牌。
        if (p.enable && ctx.matchState === "MATCH_ACTIVE" && ctx.roundState !== "R_ROUND_OVER" && ctx.currentTurnSeat === seatNo) {
          this.clearAllTimers();
          this.runBotNow(seatNo, ctx.turnSeq);
          return;
        }
        // 其它情况（取消托管 / 非本回合开启托管）：清掉旧定时器后按当前状态重新调度。
        // 取消托管时这一步尤为关键：避免此前为该座位调度的 Bot 定时器再替玩家出牌。
        this.afterStateChange(r.events);
        return;
      }
      case MT.PC_START_NEXT_ROUND_REQ: {
        const r = this.engine.dispatch({ type: "EVT_START_NEXT_ROUND", requesterSeat: seatNo });
        this.flush(r.events);
        if (!r.ok) this.sendError(seatNo, r.errorCode ?? "NOT_ALLOWED", r.error ?? "无法开始下一局");
        else this.afterStateChange(r.events);
        return;
      }
      case MT.PC_HINT_REQ: {
        this.answerHint(seatNo);
        return;
      }
      case MT.PC_EVENT_GAP_REQ: {
        const p = payload as { fromSeq: number; toSeq: number };
        this.handleGap(seatNo, p.fromSeq, p.toSeq);
        return;
      }
      case MT.PC_RESYNC_REQ: {
        this.handleResync(seatNo);
        return;
      }
      default:
        this.sendError(seatNo, "UNSUPPORTED", `不支持的消息类型 ${msgType}`);
    }
  }

  // ==================== 内部：事件应用与广播 ====================

  private apply(evt: Parameters<PlayCenterEngine["dispatch"]>[0], seatNo: number): void {
    const r = this.engine.dispatch(evt);
    this.flush(r.events);
    if (!r.ok && seatNo >= 0) {
      // REJECTED 事件只发给操作者，不广播
      this.sendError(seatNo, r.errorCode ?? "REJECTED", r.error ?? "操作被拒绝", this.engine.getContext().turnSeq);
    }
    this.afterStateChange(r.events);
  }

  /** 把引擎产生的事件写入日志并广播（REJECTED 除外，已单独处理） */
  private flush(events: readonly GameEvent[]): void {
    for (const ev of events) {
      if (ev.kind === "REJECTED") continue;
      this.log.append(ev);
      this.replay.recordEvent(ev, this.engine.getContext().roundNo);
    }
    if (events.length === 0) return;
    const broadcastable = events.filter((e) => e.kind !== "REJECTED");
    if (broadcastable.length === 0) return;
    const batch = makeBatch(broadcastable);
    const lastSeq = broadcastable[broadcastable.length - 1]!.seqNo;
    for (let s = 0; s < 4; s++) this.transport.sendToSeat(s, MT.PC_EVENT_BATCH, batch, lastSeq);
    // 单播事件（含座位专属信息）额外单独下发
    for (const ev of broadcastable) {
      if (ev.kind === "RETURN_REQUIRED") this.transport.sendToSeat(ev.seatNo!, MT.PC_RETURN_TRIBUTE_REQ, ev.payload, ev.seqNo);
      if (ev.kind === "TRIBUTE_REQUIRED") this.transport.sendToSeat(ev.seatNo!, MT.PC_TRIBUTE_REQ, ev.payload, ev.seqNo);
    }
    // 新一局发牌后手牌是私密信息，不能随事件广播：向所有真人座位下发含新手牌的快照
    if (broadcastable.some((e) => e.kind === "ROUND_STARTED")) {
      for (let seat = 0; seat < 4; seat++) {
        if (!this.opts.seats[seat]!.isBot) this.sendSnapshot(seat);
      }
    }
    // 进贡/还贡会改变手牌归属（受贡方收到具体牌），增量事件无法表达牌面：向相关座位补发快照
    const handChangedSeats = new Set<number>();
    for (const ev of broadcastable) {
      if (ev.kind === "TRIBUTE_SUBMITTED") handChangedSeats.add(ev.seatNo!);
      if (ev.kind === "RETURN_REQUIRED") handChangedSeats.add(ev.seatNo!);
      if (ev.kind === "RETURN_SUBMITTED") {
        handChangedSeats.add(ev.seatNo!);
        const to = (ev.payload as { toSeat?: number }).toSeat;
        if (typeof to === "number") handChangedSeats.add(to);
      }
    }
    for (const seatNo of handChangedSeats) this.sendSnapshot(seatNo);
    if (broadcastable.some((e) => e.kind === "MATCH_ENDED")) this.finishMatch();
  }

  private afterStateChange(events: readonly GameEvent[]): void {
    if (this.ended) return;
    this.scheduleTimers();
    // 新的一手开始：把桌面明牌推给客户端（PLAYED 事件已含 cards）
    void events;
  }

  /** 根据当前状态安排超时 / Bot 行动 */
  private scheduleTimers(): void {
    this.clearAllTimers();
    const ctx = this.engine.getContext();
    if (ctx.matchState !== "MATCH_ACTIVE") return;
    if (ctx.roundState === "R_ROUND_OVER") return;
    const seat = ctx.currentTurnSeat;
    const meta = ctx.seatMeta[seat]!;
    const turnSeq = ctx.turnSeq;

    if (meta.isBot || meta.isHostage || !meta.isOnline) {
      // Bot 或托管：拟人化延迟后行动
      const [lo, hi] = this.botDelay;
      const delay = lo + Math.floor(this.rng() * (hi - lo));
      // 倒计时同步：Bot 回合的倒计时读数应等于其实际拟人化延迟，
      // 否则屏幕上的秒数与真实出牌时刻完全不同步（DECISIONS I82）。
      // 通过补发一条 TURN_CHANGED 覆盖引擎给出的整回合时限。
      this.overrideTurnClock(turnSeq, delay);
      const handle = this.setTimeoutFn(() => {
        this.timers.delete(`bot-${turnSeq}`);
        const cur = this.engine.getContext();
        if (cur.turnSeq !== turnSeq || cur.matchState !== "MATCH_ACTIVE") return;
        // 若该座位此刻已不再是 Bot/托管（例如玩家取消了托管），不得由 Bot 代打
        const m = cur.seatMeta[cur.currentTurnSeat]!;
        if (!m.isBot && !m.isHostage && m.isOnline) return;
        const r = this.engine.dispatch({ type: "EVT_BOT_STEP", seatNo: cur.currentTurnSeat });
        this.flush(r.events);
        this.afterStateChange(r.events);
      }, Math.max(0, delay));
      this.timers.set(`bot-${turnSeq}`, { kind: "bot", turnSeq, handle });
      return;
    }

    // 真人：倒计时超时后 Bot 代打
    const remaining = ctx.turnDeadlineMs === null ? this.engine.getRuleConfig().turnTimeoutMs : Math.max(0, ctx.turnDeadlineMs - this.now());
    const handle = this.setTimeoutFn(() => {
      this.timers.delete(`turn-${turnSeq}`);
      const cur = this.engine.getContext();
      if (cur.turnSeq !== turnSeq || cur.matchState !== "MATCH_ACTIVE") return;
      const r = this.engine.dispatch({ type: "EVT_TURN_TIMEOUT", seatNo: cur.currentTurnSeat, turnSeq });
      this.flush(r.events);
      this.afterStateChange(r.events);
    }, remaining);
    this.timers.set(`turn-${turnSeq}`, { kind: "turn", turnSeq, handle });
  }

  /** 立即（下一个定时器节拍）由 Bot 代该座位行动；执行前复核轮次与托管/Bot 状态 */
  private runBotNow(seatNo: number, turnSeq: number): void {
    const handle = this.setTimeoutFn(() => {
      this.timers.delete(`bot-${turnSeq}`);
      const cur = this.engine.getContext();
      if (cur.turnSeq !== turnSeq || cur.matchState !== "MATCH_ACTIVE") return;
      const m = cur.seatMeta[seatNo]!;
      if (!m.isBot && !m.isHostage) return; // 玩家已取消托管
      const r2 = this.engine.dispatch({ type: "EVT_BOT_STEP", seatNo: cur.currentTurnSeat });
      this.flush(r2.events);
      this.afterStateChange(r2.events);
    }, 0);
    this.timers.set(`bot-${turnSeq}`, { kind: "bot", turnSeq, handle });
  }

  /**
   * 校正当前回合的倒计时读数（不改变引擎的 turnDeadlineMs 语义，只影响下发给客户端的显示值）。
   * 用于 Bot/托管回合：让屏幕上的秒数与 Bot 实际出牌时刻一致（DECISIONS I82）。
   * 由引擎发出事件以保证 seqNo 连续。
   */
  private overrideTurnClock(turnSeq: number, remainingMs: number): void {
    const events = this.engine.overrideTurnClock(turnSeq, remainingMs);
    if (events.length === 0) return;
    // 与普通事件一样写入日志，保持 seqNo 连续（否则重连/追帧时会出现日志空洞，
    // 客户端缺口请求也拿不到对应事件，DECISIONS I87）
    for (const ev of events) {
      this.log.append(ev);
      this.replay.recordEvent(ev, this.engine.getContext().roundNo);
    }
    const batch = makeBatch(events);
    const lastSeq = events[events.length - 1]!.seqNo;
    for (let s = 0; s < 4; s++) this.transport.sendToSeat(s, MT.PC_EVENT_BATCH, batch, lastSeq);
  }

  private clearAllTimers(): void {
    for (const t of this.timers.values()) this.clearTimeoutFn(t.handle);
    this.timers.clear();
  }

  private rng(): number {
    // 拟人化延迟使用非种子随机（不影响对局逻辑可回放性）
    return Math.random();
  }

  private sendSnapshot(seatNo: number): void {
    const snap = this.buildSnapshot(seatNo);
    this.transport.sendToSeat(seatNo, MT.PC_GAME_SNAPSHOT, snap, snap.lastSeqNo);
  }

  private sendError(seatNo: number, code: string, reason: string, currentTurnSeq?: number): void {
    const payload: ErrorNotify = { code, reason, currentTurnSeq };
    this.transport.sendToSeat(seatNo, MT.PC_ERROR_NOTIFY, payload);
  }

  private answerHint(seatNo: number): void {
    const ctx = this.engine.getContext();
    const isFree = ctx.lastTrickWinnerSeat === null || ctx.lastTrickWinnerSeat === seatNo;
    const prev = isFree ? null : ctx.lastTrickPattern;
    // 智能提示：保护已有组合（不轻易拆牌）、优先减少手数、避免把逢人配当普通牌用（DECISIONS.md I53）
    const ranked = rankHints(enumerateLegalMoves(ctx.hands[seatNo]!, prev, ctx.levelRank), ctx.hands[seatNo]!, prev);
    this.transport.sendToSeat(seatNo, MT.PC_HINT_RESP, {
      ok: true,
      candidates: ranked.slice(0, 10).map((m) => m.cards.map((c) => c.id)),
    });
  }

  private finishMatch(): void {
    if (this.ended) return;
    this.ended = true;
    this.clearAllTimers();
    const ctx = this.engine.getContext();
    const summary: MatchEndedSummary = {
      matchId: this.opts.matchId,
      roomId: this.opts.roomId,
      roomKind: this.opts.roomKind,
      winnerTeam: ctx.matchWinnerTeam ?? 0,
      teamLevels: ctx.teamLevels,
      roundNo: ctx.roundNo,
      players: this.opts.seats.map((s, i) => ({
        userId: s.userId,
        nickname: s.nickname ?? s.userId,
        seatNo: i,
        team: (i % 2) as 0 | 1,
        isBot: s.isBot,
      })),
      replay: this.replay.finalize(this.now(), ctx.matchWinnerTeam ?? 0, ctx.teamLevels, ctx.seed),
    };
    this.matchEndedSummary = summary;
    this.transport.sendToSeat(0, MT.PC_MATCH_OVER_NOTIFY, { winnerTeam: summary.winnerTeam }, undefined);
    this.opts.onMatchEnded?.(summary);
  }
}

function makeBatch(events: readonly GameEvent[]): EventBatchDto {
  return {
    fromSeq: events[0]!.seqNo,
    toSeq: events[events.length - 1]!.seqNo,
    events: events.map(toGameEventDto),
  };
}

export function toGameEventDto(ev: GameEvent): GameEventDto {
  const dto: GameEventDto = { seqNo: ev.seqNo, timestampMs: Date.now(), kind: ev.kind, seatNo: ev.seatNo, payload: ev.payload };
  return dto;
}

