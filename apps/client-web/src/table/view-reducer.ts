/**
 * Peer 侧视图状态：按 (epoch, seqNo) 规则应用 Host 下发的增量事件与快照。
 * Peer 不运行规则引擎、不做合法性裁决，只维护“脱敏视图”。
 */
import type { CardDto, GameEventDto, ViewSnapshot } from "@guandan/protocol";

/**
 * 桌面最近一手出牌：只保留最后一位出牌者打出的牌（后出者压制前，前者即作废清空）。
 * 选择“不出”的玩家不显示牌，只在其区域显示“不出”标记（由 table.passedSeats 驱动）。
 */
export interface TrickPlay {
  seatNo: number;
  cards: CardDto[];
  pattern: HandPatternDtoLike;
}
export interface HandPatternDtoLike {
  type: string;
  mainWeight: number;
  length: number;
}

export interface TableView {
  epoch: number;
  appliedSeqNo: number;
  snapshot: ViewSnapshot;
  /** 本圈内各家的出牌（座位 → 出牌）；一圈结束（新一轮自由出牌）后清空 */
  trick: TrickPlay[];
  /**
   * 当前回合在本机时钟下的截止时刻（毫秒）。由“收到消息的本地时刻 + 服务端剩余毫秒”推得，
   * 因此倒计时**不依赖**客户端与服务端的时钟是否一致。
   */
  turnEndsAtLocal: number | null;
  /** 当前需要操作的座位（用于判断倒计时是否属于“我”） */
  actingSeat: number | null;
  /** 本地选中的手牌 id */
  selectedIds: number[];
  /** 最近一次服务端拒绝的原因（展示后清除） */
  lastError: { code: string; reason: string } | null;
  /** 当前是否等待服务端确认（防连点） */
  pending: boolean;
}

export function initialView(): TableView | null {
  return null;
}

export function viewFromSnapshot(snapshot: ViewSnapshot, prev: TableView | null = null, receivedAt = Date.now()): TableView {
  const rem = snapshot.table.turnRemainingMs;
  const actingSeat = snapshot.table.currentTurnSeat;
  // 倒计时基线以“本机收到消息的时刻 + 服务端剩余时间”计算。
  // 若这次的行动座位与本地已知的是同一回合（turnSeq 未变），则保留原基线，
  // 避免同一回合内因补发快照而把倒计时反复重置（进还贡阶段尤其明显）。
  const sameTurn = prev !== null && prev.epoch === snapshot.epoch && prev.snapshot.table.turnSeq === snapshot.table.turnSeq && prev.turnEndsAtLocal !== null;
  const turnEndsAtLocal = rem === null || rem === undefined ? null : sameTurn ? prev.turnEndsAtLocal : receivedAt + rem;
  return {
    epoch: snapshot.epoch,
    appliedSeqNo: snapshot.lastSeqNo,
    snapshot,
    turnEndsAtLocal,
    actingSeat,
    // 快照不含历史出牌明细：只能从当前这一手开始重建
    // 快照只代表“最近一手”权威；桌面一圈展示由事件流累积（避免快照重置把整圈清掉）
    trick: [],
    selectedIds: prev && prev.epoch === snapshot.epoch ? prev.selectedIds.filter((id) => snapshot.myHand.some((c) => c.id === id)) : [],
    lastError: prev?.lastError ?? null,
    pending: false,
  };
}

/**
 * 应用一批增量事件。按 (epoch, seqNo) 规则：
 *  - epoch < 本地：丢弃（旧 Host 残留）
 *  - epoch > 本地：返回 "need-snapshot"（迁移握手未完成）
 *  - seqNo <= 本地：丢弃（重复）
 *  - 跳号：返回 "gap"
 */
export type ApplyResult =
  | { kind: "applied"; view: TableView }
  | { kind: "gap"; fromSeq: number; toSeq: number }
  | { kind: "stale" }
  | { kind: "need-snapshot" };

export function applyEventBatch(view: TableView, events: GameEventDto[], epoch: number, receivedAt = Date.now()): ApplyResult {
  if (epoch < view.epoch) return { kind: "stale" };
  if (epoch > view.epoch) return { kind: "need-snapshot" };
  if (events.length === 0) return { kind: "applied", view };
  const first = events[0]!.seqNo;
  if (first > view.appliedSeqNo + 1) return { kind: "gap", fromSeq: view.appliedSeqNo + 1, toSeq: first - 1 };
  let v = view;
  for (const ev of events) {
    if (ev.seqNo <= v.appliedSeqNo) continue;
    v = applyOne(v, ev, receivedAt);
    if (v.trick.length > 8) v.trick = v.trick.slice(-8);
  }
  return { kind: "applied", view: v };
}

function applyOne(view: TableView, ev: GameEventDto, receivedAt: number): TableView {
  const s = structuredClone(view.snapshot);
  let turnEndsAtLocal = view.turnEndsAtLocal;
  let actingSeat = view.actingSeat;
  let trick = view.trick;
  const seat = ev.seatNo;
  const p = ev.payload as Record<string, unknown>;
  switch (ev.kind) {
    case "ROUND_STARTED":
      s.matchInfo.roundNo = (p.roundNo as number) ?? s.matchInfo.roundNo;
      s.matchInfo.levelRank = (p.levelRank as number) ?? s.matchInfo.levelRank;
      s.roundState.finishedOrder = [];
      s.roundState.settlement = null;
      s.table.lastPlayed = null;
      s.table.lastTrickPattern = null;
      s.table.lastTrickWinnerSeat = null;
      s.table.passedSeats = [];
      s.players.forEach((pl) => (pl.finishedRank = null));
      break;
    case "TRIBUTE_REQUIRED":
      if (seat === s.viewerSeat) s.roundState.tribute.eligibleTributeIds = (p.eligibleTributeIds as number[]) ?? [];
      break;
    case "TRIBUTE_SUBMITTED": {
      const card = p.card as CardDto | undefined;
      if (seat !== undefined) {
        s.players[seat]!.remainingCount -= 1;
        s.roundState.tribute.pendingGivers = s.roundState.tribute.pendingGivers.filter((x) => x !== seat);
      }
      // 我进贡：从手牌中移除这张牌（按 id，兼容只带 cardId 的旧事件）
      if (seat === s.viewerSeat) {
        s.myHand = s.myHand.filter((c) => c.id !== (card?.id ?? (p.cardId as number)));
        s.roundState.tribute.eligibleTributeIds = [];
      }
      break;
    }
    case "RETURN_REQUIRED":
      if (seat === s.viewerSeat) {
        s.roundState.tribute.eligibleReturnIds = (p.eligibleReturnIds as number[]) ?? [];
        s.roundState.tribute.isReturnFallback = !!p.isFallback;
      }
      if (typeof p.fromSeat === "number") s.roundState.tribute.targets[p.fromSeat] = seat ?? -1;
      if (seat !== undefined) s.players[seat]!.remainingCount += 1;
      break;
    case "RETURN_SUBMITTED": {
      const card = p.card as CardDto | undefined;
      const toSeat = typeof p.toSeat === "number" ? (p.toSeat as number) : null;
      if (seat !== undefined) s.players[seat]!.remainingCount -= 1;
      if (toSeat !== null) s.players[toSeat]!.remainingCount += 1;
      s.roundState.tribute.pendingReceivers = s.roundState.tribute.pendingReceivers.filter((x) => x !== seat);
      // 我还贡：从手牌中移除
      if (seat === s.viewerSeat) {
        s.roundState.tribute.eligibleReturnIds = [];
        s.roundState.tribute.isReturnFallback = false;
        s.myHand = s.myHand.filter((c) => c.id !== (card?.id ?? (p.cardId as number)));
      }
      // 我收到还贡：把这张牌加入手牌（事件携带完整牌面；若缺失则等待快照补发）
      if (toSeat === s.viewerSeat && card) {
        if (!s.myHand.some((c) => c.id === card.id)) s.myHand = [...s.myHand, card];
      }
      break;
    }
    case "ANTI_TRIBUTE":
      s.roundState.tribute.mode = "ANTI_TRIBUTE";
      break;
    case "PLAYED": {
      // 收到出牌事件即表明已进入行牌阶段（即使 TURN_CHANGED 未带 phase 也能正确推进）
      if (s.roundState.roundState !== "R_PLAYING") s.roundState.roundState = "R_PLAYING";
      const cards = (p.cards as CardDto[]) ?? [];
      const pattern = p.pattern as { type: string; mainWeight: number; length: number };
      if (seat !== undefined) {
        s.players[seat]!.remainingCount = (p.remainingCount as number) ?? s.players[seat]!.remainingCount - cards.length;
        s.table.lastPlayed = { seatNo: seat, cards, pattern: { ...pattern, cards } };
        s.table.lastTrickWinnerSeat = seat;
        s.table.lastTrickPattern = { ...pattern, cards };
        if (p.isFinished) {
          s.roundState.finishedOrder.push(seat);
          s.players[seat]!.finishedRank = s.roundState.finishedOrder.length;
        }
      }
      // 新一轮（大者自由出牌）：清空上一圈各家展示与“不出”标记，只留新的这一手
      if (p.isNewTrick) {
        trick = [];
        s.table.passedSeats = [];
      }
      // 本圈各家出牌累积展示：其余玩家各自区域一直显示自己这轮的牌，直到本轮结束被清空
      const rest = trick.filter((t) => t.seatNo !== seat);
      trick = [...rest, { seatNo: seat!, cards, pattern }];
      if (seat === s.viewerSeat) s.myHand = s.myHand.filter((c) => !cards.some((x) => x.id === c.id));
      break;
    }
    case "PASSED":
      // 该玩家不要：记入不出名单，并隐藏他本圈此前出的牌（区域只显示“不要”，DECISIONS I68）
      if (seat !== undefined) {
        if (!s.table.passedSeats.includes(seat)) s.table.passedSeats.push(seat);
        trick = trick.filter((t) => t.seatNo !== seat);
      }
      break;
    case "TURN_CHANGED": {
      const t = s.table;
      if (typeof p.turnSeq === "number") t.turnSeq = p.turnSeq;
      if (typeof p.deadlineMs === "number") t.turnDeadlineMs = p.deadlineMs;
      if (typeof p.remainingMs === "number" && typeof p.turnSeq === "number") {
        const isNewTurn = p.turnSeq !== view.snapshot.table.turnSeq;
        // clockOverride：服务端校正同一回合的倒计时（Bot/托管回合的实际拟人化延迟），
        // 需覆盖既有基线，保证屏幕秒数与真实出牌时刻同步（DECISIONS I82）
        const isClockOverride = p.clockOverride === true;
        if (isNewTurn || isClockOverride) {
          // 相对倒计时：以本机收到该事件的时刻为基准
          t.turnRemainingMs = p.remainingMs;
          turnEndsAtLocal = receivedAt + p.remainingMs;
        }
      }
      if (seat !== undefined) {
        t.currentTurnSeat = seat;
        actingSeat = seat;
      }
      if (typeof p.phase === "string") {
        s.roundState.roundState = p.phase;
        if (p.phase === "R_PLAYING") {
          s.roundState.tribute.eligibleTributeIds = [];
          s.roundState.tribute.eligibleReturnIds = [];
          s.roundState.tribute.pendingGivers = [];
          s.roundState.tribute.pendingReceivers = [];
        }
      }
      break;
    }
    case "JIEFENG":
      if (seat !== undefined) {
        s.table.lastTrickWinnerSeat = seat;
        s.table.lastTrickPattern = null;
        s.table.lastPlayed = null;
        trick = [];
      }
      break;
    case "TIMEOUT":
      break;
    case "HOSTAGE_CHANGED":
      if (seat !== undefined) s.players[seat]!.isHostage = !!p.enable;
      break;
    case "NICKNAME_CHANGED":
      if (seat !== undefined && typeof p.nickname === "string") s.players[seat]!.nickname = p.nickname;
      break;
    case "ROUND_SETTLED":
      s.roundState.settlement = p as unknown as ViewSnapshot["roundState"]["settlement"];
      s.roundState.roundState = "R_ROUND_OVER";
      break;
    case "MATCH_ENDED":
      s.matchInfo.matchState = "MATCH_ENDED";
      s.matchInfo.matchWinnerTeam = (p.winnerTeam as 0 | 1) ?? null;
      break;
    case "REJECTED":
      break;
    default:
      break;
  }
  if (ev.kind === "ROUND_SETTLED" || ev.kind === "MATCH_ENDED") {
    turnEndsAtLocal = null;
    trick = [];
  }
  // 任何事件后：剔除已不在手牌中的选中项（如刚打出的牌、进贡/还贡移走的牌），
  // 避免把已不存在的牌 id 发给服务端
  const handIds = new Set(s.myHand.map((c) => c.id));
  const selectedIds = view.selectedIds.filter((id) => handIds.has(id));
  // 出牌成功后清空选择，避免残留
  const cleared = ev.kind === "PLAYED" && ev.seatNo === s.viewerSeat ? [] : selectedIds;
  return { ...view, snapshot: s, appliedSeqNo: ev.seqNo, pending: false, turnEndsAtLocal, actingSeat, trick, selectedIds: cleared };
}
