/**
 * 按玩家视角生成脱敏的 ViewSnapshot。
 * Peer 只能看到：己方手牌、各家剩余牌数、桌面明牌、公开状态。
 */
import type {
  CardDto,
  HandPatternDto,
  MatchInfoDto,
  PlayerPublicInfo,
  RoundStateInfoDto,
  RuleConfigDto,
  TableStateDto,
  TributeViewDto,
  ViewSnapshot,
} from "@guandan/protocol";
import { getEligibleReturnCards } from "@guandan/play-center-core";
import type { Card, HandPattern, MatchContext, RuleConfig } from "@guandan/play-center-core";

export function toCardDto(c: Card): CardDto {
  return { id: c.id, suit: c.suit, rank: c.rank, weight: c.weight, isWild: c.isWild };
}

export function toPatternDto(p: HandPattern | null): HandPatternDto | null {
  if (!p) return null;
  return { type: p.type, mainWeight: p.mainWeight, length: p.length, cards: p.cards.map(toCardDto) };
}

export function toRuleConfigDto(r: RuleConfig): RuleConfigDto {
  return { passAFailLimit: r.passAFailLimit, turnTimeoutMs: r.turnTimeoutMs, tributeTimeoutMs: r.tributeTimeoutMs };
}

/** 由 userId 稳定派生 0~7 的头像种子（无真实头像存储时的预置头像选择） */
function avatarSeedOf(userId: string): number {
  let h = 0;
  for (let i = 0; i < userId.length; i++) h = (h * 31 + userId.charCodeAt(i)) >>> 0;
  return h % 8;
}

/** 构建某个座位视角的脱敏快照（nowMs 供注入时钟使用，默认取当前时间） */
export function buildViewSnapshot(ctx: MatchContext, viewerSeat: number, ruleConfig: RuleConfig, nowMs: number = Date.now()): ViewSnapshot {
  const players: PlayerPublicInfo[] = [0, 1, 2, 3].map((s) => {
    const m = ctx.seatMeta[s]!;
    return {
      seatNo: s,
      userId: m.userId,
      nickname: m.nickname,
      avatarSeed: avatarSeedOf(m.userId),
      rankTier: m.rankTier ?? null,
      team: m.team,
      isBot: m.isBot,
      botDifficulty: m.isBot ? m.botDifficulty : undefined,
      isHostage: m.isHostage,
      isOnline: m.isOnline,
      remainingCount: ctx.hands[s]!.length,
      finishedRank: ctx.finishedOrder.includes(s) ? ctx.finishedOrder.indexOf(s) + 1 : null,
    };
  });

  const lastPlayedSeat = ctx.lastTrickWinnerSeat;
  const table: TableStateDto = {
    currentTurnSeat: ctx.currentTurnSeat,
    turnSeq: ctx.turnSeq,
    turnDeadlineMs: ctx.turnDeadlineMs,
    turnRemainingMs: ctx.turnDeadlineMs === null ? null : Math.max(0, ctx.turnDeadlineMs - nowMs),
    lastTrickWinnerSeat: ctx.lastTrickWinnerSeat,
    lastTrickPattern: toPatternDto(ctx.lastTrickPattern),
    lastPlayed: ctx.lastTrickPattern && lastPlayedSeat !== null ? { seatNo: lastPlayedSeat, cards: ctx.lastTrickPattern.cards.map(toCardDto), pattern: toPatternDto(ctx.lastTrickPattern)! } : null,
    passedSeats: [...ctx.passedSeats],
  };

  const myTasks = ctx.tributeTasks.filter((t) => t.fromSeat === viewerSeat && !t.tributedCard);
  const myReturnTasks = ctx.tributeTasks.filter((t) => t.toSeat === viewerSeat && !t.returnedCard);
  const targets: Record<number, number> = {};
  for (const t of ctx.tributeTasks) if (t.toSeat !== null) targets[t.fromSeat] = t.toSeat;

  const tribute: TributeViewDto = {
    mode: ctx.tributeMode,
    pendingGivers: ctx.tributeTasks.filter((t) => !t.tributedCard).map((t) => t.fromSeat),
    pendingReceivers: ctx.tributeTasks.filter((t) => t.toSeat !== null && !t.returnedCard).map((t) => t.toSeat!),
    eligibleTributeIds: myTasks.flatMap((t) => t.eligibleTributeIds),
    eligibleReturnIds: myReturnTasks.length > 0 ? computeEligibleReturnIds(ctx.hands[viewerSeat]!) : [],
    isReturnFallback: myReturnTasks.length > 0 ? computeReturnFallback(ctx.hands[viewerSeat]!) : false,
    targets,
  };

  const matchInfo: MatchInfoDto = {
    matchId: ctx.matchId,
    roomId: ctx.roomId,
    roomKind: ctx.roomKind,
    epoch: ctx.epoch,
    roundNo: ctx.roundNo,
    teamLevels: ctx.teamLevels,
    attackTeam: ctx.attackTeam,
    failACount: ctx.failACount,
    levelRank: ctx.levelRank,
    matchState: ctx.matchState,
    matchWinnerTeam: ctx.matchWinnerTeam,
  };

  const roundState: RoundStateInfoDto = {
    roundState: ctx.roundState,
    finishedOrder: [...ctx.finishedOrder],
    settlement: ctx.lastSettlement,
    tribute,
  };

  return {
    epoch: ctx.epoch,
    lastSeqNo: ctx.seqNo,
    viewerSeat,
    matchInfo,
    roundState,
    myHand: ctx.hands[viewerSeat]!.map(toCardDto),
    players,
    table,
    ruleConfig: toRuleConfigDto(ruleConfig),
  };
}

function computeEligibleReturnIds(hand: Card[]): number[] {
  return getEligibleReturnCards(hand).cards.map((c) => c.id);
}

function computeReturnFallback(hand: Card[]): boolean {
  return getEligibleReturnCards(hand).isFallback;
}
