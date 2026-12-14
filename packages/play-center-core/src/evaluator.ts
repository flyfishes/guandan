/**
 * 含红桃“逢人配”的牌型识别与压制比较。对应 doc/Algorithm.md 第二、三节。
 *
 * 识别顺序固定为“炸弹 > 同花顺 > 常规牌型”，保证同一组牌只有一种解释（最大牌力优先）。
 */
import type { Card, HandPattern, PatternType } from "./types.js";
import { calcCardWeight } from "./deck.js";

export function getTypePriority(type: PatternType): number {
  switch (type) {
    case "KING_BOMB":
      return 9;
    case "BOMB_8_PLUS":
      return 8;
    case "BOMB_7":
      return 7;
    case "BOMB_6":
      return 6;
    case "STRAIGHT_FLUSH":
      return 5;
    case "BOMB_5":
      return 4;
    case "BOMB_4":
      return 3;
    case "SINGLE":
    case "PAIR":
    case "TRIPLE":
    case "FULL_HOUSE":
    case "STRAIGHT":
    case "TRIPLE_PAIR":
    case "STEEL_PLATE":
      return 2;
    default:
      return 0;
  }
}

export function isBomb(type: PatternType): boolean {
  return getTypePriority(type) >= 3;
}

function getBombPatternType(count: number): PatternType {
  if (count >= 8) return "BOMB_8_PLUS";
  if (count === 7) return "BOMB_7";
  if (count === 6) return "BOMB_6";
  if (count === 5) return "BOMB_5";
  return "BOMB_4";
}

function countBy(items: Card[], key: (c: Card) => number): Map<number, number> {
  const map = new Map<number, number>();
  for (const c of items) {
    const k = key(c);
    map.set(k, (map.get(k) ?? 0) + 1);
  }
  return map;
}

export interface WindowMatch {
  ok: boolean;
  maxPoint: number;
}

// 顺子窗口：从大到小，确保逢人配优先向高位补齐（4-5-6-7 + 配 → 4..8）
export const STRAIGHT_WINDOWS: ReadonlyArray<{ seq: readonly number[]; maxPoint: number }> = [
  { seq: [10, 11, 12, 13, 14], maxPoint: 14 },
  { seq: [9, 10, 11, 12, 13], maxPoint: 13 },
  { seq: [8, 9, 10, 11, 12], maxPoint: 12 },
  { seq: [7, 8, 9, 10, 11], maxPoint: 11 },
  { seq: [6, 7, 8, 9, 10], maxPoint: 10 },
  { seq: [5, 6, 7, 8, 9], maxPoint: 9 },
  { seq: [4, 5, 6, 7, 8], maxPoint: 8 },
  { seq: [3, 4, 5, 6, 7], maxPoint: 7 },
  { seq: [2, 3, 4, 5, 6], maxPoint: 6 },
  { seq: [14, 2, 3, 4, 5], maxPoint: 5 },
];

// 三连对窗口：Q-K-A 最大，A-2-3 最小
export const TRIPLE_PAIR_WINDOWS: ReadonlyArray<{ seq: readonly number[]; maxPoint: number }> = [
  { seq: [12, 13, 14], maxPoint: 14 },
  { seq: [11, 12, 13], maxPoint: 13 },
  { seq: [10, 11, 12], maxPoint: 12 },
  { seq: [9, 10, 11], maxPoint: 11 },
  { seq: [8, 9, 10], maxPoint: 10 },
  { seq: [7, 8, 9], maxPoint: 9 },
  { seq: [6, 7, 8], maxPoint: 8 },
  { seq: [5, 6, 7], maxPoint: 7 },
  { seq: [4, 5, 6], maxPoint: 6 },
  { seq: [3, 4, 5], maxPoint: 5 },
  { seq: [2, 3, 4], maxPoint: 4 },
  { seq: [14, 2, 3], maxPoint: 3 },
];

// 钢板窗口：KKK-AAA 最大，AAA-222 最小
export const STEEL_PLATE_WINDOWS: ReadonlyArray<{ seq: readonly number[]; maxPoint: number }> = [
  { seq: [13, 14], maxPoint: 14 },
  { seq: [12, 13], maxPoint: 13 },
  { seq: [11, 12], maxPoint: 12 },
  { seq: [10, 11], maxPoint: 11 },
  { seq: [9, 10], maxPoint: 10 },
  { seq: [8, 9], maxPoint: 9 },
  { seq: [7, 8], maxPoint: 8 },
  { seq: [6, 7], maxPoint: 7 },
  { seq: [5, 6], maxPoint: 6 },
  { seq: [4, 5], maxPoint: 5 },
  { seq: [3, 4], maxPoint: 4 },
  { seq: [2, 3], maxPoint: 3 },
  { seq: [14, 2], maxPoint: 2 },
];

export function matchStraight(normals: Card[], wildCount: number): WindowMatch {
  const ranks = normals.map((c) => c.rank);
  if (new Set(ranks).size !== ranks.length) return { ok: false, maxPoint: 0 };
  for (const w of STRAIGHT_WINDOWS) {
    const allIn = ranks.every((r) => w.seq.includes(r));
    if (allIn && ranks.length + wildCount === 5) return { ok: true, maxPoint: w.maxPoint };
  }
  return { ok: false, maxPoint: 0 };
}

function matchFullHouse(normals: Card[], wildCount: number, levelRank: number): { ok: boolean; tripleWeight: number } {
  const counts = countBy(normals, (c) => c.rank);
  const ranks = Array.from(counts.keys());
  if (ranks.length > 2) return { ok: false, tripleWeight: 0 };
  for (const cnt of counts.values()) if (cnt > 3) return { ok: false, tripleWeight: 0 };

  let best = -1;
  for (const tripleRank of ranks) {
    const pairRank = ranks.find((r) => r !== tripleRank) ?? null;
    const needTriple = Math.max(0, 3 - (counts.get(tripleRank) ?? 0));
    const needPair = pairRank === null ? 2 : Math.max(0, 2 - (counts.get(pairRank) ?? 0));
    if (needTriple + needPair === wildCount) {
      const w = calcCardWeight(tripleRank, levelRank);
      if (w > best) best = w;
    }
  }
  return best >= 0 ? { ok: true, tripleWeight: best } : { ok: false, tripleWeight: 0 };
}

export function matchTriplePair(normals: Card[], wildCount: number): WindowMatch {
  const counts = countBy(normals, (c) => c.rank);
  for (const cnt of counts.values()) if (cnt > 2) return { ok: false, maxPoint: 0 };
  const ranks = Array.from(counts.keys());
  for (const w of TRIPLE_PAIR_WINDOWS) {
    if (!ranks.every((r) => w.seq.includes(r))) continue;
    let needed = 0;
    for (const r of w.seq) needed += 2 - (counts.get(r) ?? 0);
    if (needed === wildCount) return { ok: true, maxPoint: w.maxPoint };
  }
  return { ok: false, maxPoint: 0 };
}

export function matchSteelPlate(normals: Card[], wildCount: number): WindowMatch {
  const counts = countBy(normals, (c) => c.rank);
  for (const cnt of counts.values()) if (cnt > 3) return { ok: false, maxPoint: 0 };
  const ranks = Array.from(counts.keys());
  for (const w of STEEL_PLATE_WINDOWS) {
    if (!ranks.every((r) => w.seq.includes(r))) continue;
    let needed = 0;
    for (const r of w.seq) needed += 3 - (counts.get(r) ?? 0);
    if (needed === wildCount) return { ok: true, maxPoint: w.maxPoint };
  }
  return { ok: false, maxPoint: 0 };
}

/** 判断一组牌是否同花色（逢人配可充当任意花色，不计入花色约束） */
function allSameSuit(normals: Card[]): boolean {
  if (normals.length === 0) return true;
  const first = normals[0]!.suit;
  return normals.every((c) => c.suit === first);
}

/**
 * 识别一组牌的牌型。顺序：天王炸 → 含王限制 → 炸弹 → 同花顺 → 常规牌型。
 */
export function evaluateHand(cards: readonly Card[], levelRank: number): HandPattern {
  const n = cards.length;
  const list = [...cards];
  if (n === 0) return { type: "INVALID", mainWeight: 0, length: 0, cards: [] };

  // 1. 王：逢人配不能替代大小王；含王的牌组只能是单王、同色王对或天王炸
  const jokers = list.filter((c) => c.suit === 4);
  if (jokers.length === 4 && n === 4) {
    return { type: "KING_BOMB", mainWeight: 999, length: 4, cards: list };
  }
  if (jokers.length > 0) {
    if (n === 1) return { type: "SINGLE", mainWeight: jokers[0]!.weight, length: 1, cards: list };
    if (n === 2 && jokers.length === 2 && jokers[0]!.rank === jokers[1]!.rank) {
      return { type: "PAIR", mainWeight: jokers[0]!.weight, length: 2, cards: list };
    }
    return { type: "INVALID", mainWeight: 0, length: n, cards: list };
  }

  // 2. 分离逢人配与普通牌
  const wilds = list.filter((c) => c.isWild);
  const normals = list.filter((c) => !c.isWild);
  const wCount = wilds.length;

  // 全为逢人配：1 张为级牌单张；2 张为级牌对子
  if (normals.length === 0) {
    if (n === 1) return { type: "SINGLE", mainWeight: 15, length: 1, cards: list };
    if (n === 2) return { type: "PAIR", mainWeight: 15, length: 2, cards: list };
    return { type: "INVALID", mainWeight: 0, length: n, cards: list };
  }

  // 3. 炸弹：所有普通牌点数相同，总张数 4..10
  const normalRanks = new Set(normals.map((c) => c.rank));
  if (n >= 4 && n <= 10 && normalRanks.size === 1) {
    return {
      type: getBombPatternType(n),
      mainWeight: calcCardWeight(normals[0]!.rank, levelRank),
      length: n,
      cards: list,
    };
  }

  // 4. 同花顺（固定 5 张）：普通牌同花色且成顺
  if (n === 5 && allSameSuit(normals)) {
    const sf = matchStraight(normals, wCount);
    if (sf.ok) return { type: "STRAIGHT_FLUSH", mainWeight: sf.maxPoint, length: 5, cards: list };
  }

  // 5. 常规牌型
  switch (n) {
    case 1:
      return { type: "SINGLE", mainWeight: normals[0]!.weight, length: 1, cards: list };
    case 2:
      if (normalRanks.size === 1) return { type: "PAIR", mainWeight: normals[0]!.weight, length: 2, cards: list };
      break;
    case 3:
      if (normalRanks.size === 1) return { type: "TRIPLE", mainWeight: normals[0]!.weight, length: 3, cards: list };
      break;
    case 5: {
      const straight = matchStraight(normals, wCount);
      if (straight.ok) return { type: "STRAIGHT", mainWeight: straight.maxPoint, length: 5, cards: list };
      const fh = matchFullHouse(normals, wCount, levelRank);
      if (fh.ok) return { type: "FULL_HOUSE", mainWeight: fh.tripleWeight, length: 5, cards: list };
      break;
    }
    case 6: {
      const steel = matchSteelPlate(normals, wCount);
      if (steel.ok) return { type: "STEEL_PLATE", mainWeight: steel.maxPoint, length: 6, cards: list };
      const tp = matchTriplePair(normals, wCount);
      if (tp.ok) return { type: "TRIPLE_PAIR", mainWeight: tp.maxPoint, length: 6, cards: list };
      break;
    }
    default:
      break;
  }

  return { type: "INVALID", mainWeight: 0, length: n, cards: list };
}

/**
 * 判断 curr 能否压制 prev。prev 为 null 表示自由出牌。
 */
export function canBeatPattern(curr: HandPattern, prev: HandPattern | null): boolean {
  if (curr.type === "INVALID") return false;
  if (!prev || prev.type === "INVALID") return true;

  const currPrio = getTypePriority(curr.type);
  const prevPrio = getTypePriority(prev.type);

  if (currPrio >= 3 || prevPrio >= 3) {
    if (currPrio !== prevPrio) return currPrio > prevPrio;
    if (curr.type === "BOMB_8_PLUS" && curr.length !== prev.length) return curr.length > prev.length;
    return curr.mainWeight > prev.mainWeight;
  }

  if (curr.type !== prev.type || curr.length !== prev.length) return false;
  return curr.mainWeight > prev.mainWeight;
}

/** 牌型中文化名称 */
export const PATTERN_NAMES: Record<PatternType, string> = {
  INVALID: "非法牌型",
  SINGLE: "单张",
  PAIR: "对子",
  TRIPLE: "三张",
  FULL_HOUSE: "三带二",
  STRAIGHT: "顺子",
  TRIPLE_PAIR: "三连对",
  STEEL_PLATE: "钢板",
  BOMB_4: "四炸",
  BOMB_5: "五炸",
  STRAIGHT_FLUSH: "同花顺",
  BOMB_6: "六炸",
  BOMB_7: "七炸",
  BOMB_8_PLUS: "八炸及以上",
  KING_BOMB: "天王炸",
};
