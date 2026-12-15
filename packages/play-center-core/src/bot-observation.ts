/**
 * Bot 公开信息观察对象（DECISIONS I88）。
 *
 * 防作弊约束：AI 只能看到“公开信息 + 自己的手牌”，
 * ——绝不包含其他玩家的手牌内容（只有剩牌数、名次、最近牌型）。
 * 决策代码统一通过 BotObservation 读取局面，测试可用“替换对手手牌内容、
 * 公开信息不变”验证决策不变。
 */
import type { BotDifficulty, Card, HandPattern, MatchContext, MatchState, RoundState, Team, TributeMode } from "./types.js";

export interface BotSeatView {
  seatNo: number;
  team: Team;
  /** 剩余手牌张数（公开信息） */
  remainingCount: number;
  /** 已出完的名次（1=头游…4=末游）；未出完为 null */
  finishedRank: number | null;
  /** 该座位最近一次主动出牌的牌型类型（队友送牌信号） */
  lastPlayedType?: string;
}

export interface BotObservation {
  seatNo: number;
  difficulty: BotDifficulty;
  levelRank: number;
  teamLevels: [number, number];
  attackTeam: Team | null;
  matchState: MatchState;
  roundState: RoundState;
  roundNo: number;
  tributeMode: TributeMode;
  /** 自己的手牌（私有信息，仅本座位可见） */
  hand: readonly Card[];
  /** 四家公开信息 */
  seats: readonly BotSeatView[];
  currentTurnSeat: number;
  lastTrickWinnerSeat: number | null;
  lastTrickPattern: HandPattern | null;
  passedSeats: readonly number[];
  /** 本局已出的明牌（公开信息，供记牌器使用） */
  playedCards: readonly Card[];
}

/** 从对局上下文抽取 Bot 可用的公开信息（+ 自己手牌） */
export function observeForBot(ctx: MatchContext, seatNo: number): BotObservation {
  const seats: BotSeatView[] = [0, 1, 2, 3].map((s) => {
    const meta = ctx.seatMeta[s]!;
    const finishedIndex = ctx.finishedOrder.indexOf(s);
    return {
      seatNo: s,
      team: meta.team,
      remainingCount: ctx.hands[s]?.length ?? 0,
      finishedRank: finishedIndex >= 0 ? finishedIndex + 1 : null,
      lastPlayedType: ctx.lastPlayedTypeBySeat[s],
    };
  });
  const meta = ctx.seatMeta[seatNo]!;
  return {
    seatNo,
    difficulty: meta.botDifficulty,
    levelRank: ctx.levelRank,
    teamLevels: ctx.teamLevels,
    attackTeam: ctx.attackTeam,
    matchState: ctx.matchState,
    roundState: ctx.roundState,
    roundNo: ctx.roundNo,
    tributeMode: ctx.tributeMode,
    hand: ctx.hands[seatNo] ?? [],
    seats,
    currentTurnSeat: ctx.currentTurnSeat,
    lastTrickWinnerSeat: ctx.lastTrickWinnerSeat,
    lastTrickPattern: ctx.lastTrickPattern,
    passedSeats: ctx.passedSeats,
    playedCards: ctx.playedCards,
  };
}
