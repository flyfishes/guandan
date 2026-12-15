/**
 * Bot 形势判断（DECISIONS I88）。
 * 只依赖 BotObservation（公开信息 + 自己手牌）。
 */
import type { BotObservation } from "./bot-observation.js";
import type { Card, HandPattern, Team } from "./types.js";

export type GamePhase = "OPENING" | "MIDGAME" | "ENDGAME";

export interface Situation {
  seatNo: number;
  myTeam: Team;
  partnerSeat: number;
  /** 下家：行动在本机之后的对手 */
  nextSeat: number;
  /** 上家：行动在本机之前的对手 */
  prevSeat: number;
  myRemaining: number;
  partnerRemaining: number;
  nextRemaining: number;
  prevRemaining: number;
  opponentMinRemaining: number;
  /** 对家/对手是否已出完 */
  partnerFinished: boolean;
  partnerRank: number | null;
  /** 我方 / 对方已出完人数 */
  myTeamFinished: number;
  opponentsFinished: number;
  /** 头游归属（未产生时为 null） */
  firstPlaceTeam: Team | null;
  /** 是否自由领牌（上一手最大是本机或桌面空） */
  isFreeLead: boolean;
  /** 当前桌面最大是否属于队友/对手 */
  followingPartner: boolean;
  followingOpponent: boolean;
  lastTrickPattern: HandPattern | null;
  /** 局面阶段 */
  phase: GamePhase;
  /** 记牌器：按 weight 2..17 索引的“未见牌”数量（已扣除自己手牌与本局明牌） */
  unseen: number[];
  /** 未见牌中最高的单张权重（0 表示没有未见牌） */
  topUnseenWeight: number;
}

/** 记牌器：按 weight 2..17 统计“我看不到的牌”的数量 */
export function buildUnseenCounter(played: readonly Card[], myHand: readonly Card[], levelRank: number): number[] {
  const total = new Array<number>(18).fill(0);
  // 两副牌各点数张数
  for (let rank = 2; rank <= 14; rank++) {
    const w = rank === levelRank ? 15 : rank;
    total[w]! += 8;
  }
  total[16]! += 2; // 小王
  total[17]! += 2; // 大王
  for (const c of [...played, ...myHand]) total[c.weight]! -= 1;
  return total;
}

export function evaluateSituation(obs: BotObservation): Situation {
  const seatNo = obs.seatNo;
  const mySeat = obs.seats.find((s) => s.seatNo === seatNo)!;
  const partnerSeat = (seatNo + 2) % 4;
  const nextSeat = (seatNo + 1) % 4;
  const prevSeat = (seatNo + 3) % 4;
  const seatOf = (s: number): typeof mySeat => obs.seats.find((x) => x.seatNo === s)!;
  const partner = seatOf(partnerSeat);
  const next = seatOf(nextSeat);
  const prev = seatOf(prevSeat);
  const opponents = [next, prev];

  const myTeam = mySeat.team;
  const myTeamFinished = obs.seats.filter((s) => s.team === myTeam && s.finishedRank !== null).length;
  const opponentsFinished = obs.seats.filter((s) => s.team !== myTeam && s.finishedRank !== null).length;
  const first = obs.seats.find((s) => s.finishedRank === 1) ?? null;
  const winnerSeat = obs.lastTrickWinnerSeat;
  const isFreeLead = winnerSeat === null || winnerSeat === seatNo;
  const winnerTeam = winnerSeat === null ? null : seatOf(winnerSeat).team;

  const unseen = buildUnseenCounter(obs.playedCards, obs.hand, obs.levelRank);
  let topUnseenWeight = 0;
  for (let w = 17; w >= 2; w--) {
    if ((unseen[w] ?? 0) > 0) {
      topUnseenWeight = w;
      break;
    }
  }

  const remaining = obs.seats.map((s) => s.remainingCount);
  const minRemaining = Math.min(...remaining);
  const phase: GamePhase =
    obs.seats.some((s) => s.finishedRank !== null) || minRemaining <= 8
      ? "ENDGAME"
      : obs.playedCards.length < 8
        ? "OPENING"
        : "MIDGAME";

  return {
    seatNo,
    myTeam,
    partnerSeat,
    nextSeat,
    prevSeat,
    myRemaining: mySeat.remainingCount,
    partnerRemaining: partner.remainingCount,
    nextRemaining: next.remainingCount,
    prevRemaining: prev.remainingCount,
    opponentMinRemaining: Math.min(...opponents.map((s) => s.remainingCount)),
    partnerFinished: partner.finishedRank !== null,
    partnerRank: partner.finishedRank,
    myTeamFinished,
    opponentsFinished,
    firstPlaceTeam: first ? first.team : null,
    isFreeLead,
    followingPartner: !isFreeLead && winnerTeam === myTeam,
    followingOpponent: !isFreeLead && winnerTeam !== null && winnerTeam !== myTeam,
    lastTrickPattern: obs.lastTrickPattern,
    phase,
    unseen,
    topUnseenWeight,
  };
}
