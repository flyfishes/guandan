/**
 * 合法出牌组合枚举：供 AI 决策与“一键提示（Hint）”共用。
 * 结果按“最小代价压制上家”排序：优先常规牌型（权重升序），其次炸弹（等级、权重升序）。
 */
import type { Card, HandPattern } from "./types.js";
import { canBeatPattern, evaluateHand, getTypePriority } from "./evaluator.js";

export interface RankedMove {
  cards: Card[];
  pattern: HandPattern;
  isBomb: boolean;
  /**
   * 打分（越高越推荐，供提示排序）：
   *  - 不破坏手牌中已有组合（不拆炸弹/三张/对子/顺子）得分高；
   *  - 出牌张数越多（单张凑成更长的牌组）越有利于减少手数，得分略高；
   *  - 炸弹惩罚重（除非必要不提示炸弹）。
   */
  hintScore?: number;
}

/** 把非王、非逢人配的手牌按 rank 分桶 */
function bucketByRank(hand: readonly Card[]): Map<number, Card[]> {
  const map = new Map<number, Card[]>();
  for (const c of hand) {
    if (c.suit === 4 || c.isWild) continue;
    const arr = map.get(c.rank) ?? [];
    arr.push(c);
    map.set(c.rank, arr);
  }
  return map;
}

// 连号窗口（自然点数，A 可作 1）
export const STRAIGHT_SEQS: ReadonlyArray<readonly number[]> = [
  [2, 3, 4, 5, 6], [3, 4, 5, 6, 7], [4, 5, 6, 7, 8], [5, 6, 7, 8, 9], [6, 7, 8, 9, 10],
  [7, 8, 9, 10, 11], [8, 9, 10, 11, 12], [9, 10, 11, 12, 13], [10, 11, 12, 13, 14], [14, 2, 3, 4, 5],
];

export const TRIPLE_PAIR_SEQS: ReadonlyArray<readonly number[]> = [
  [2, 3, 4], [3, 4, 5], [4, 5, 6], [5, 6, 7], [6, 7, 8], [7, 8, 9], [8, 9, 10], [9, 10, 11],
  [10, 11, 12], [11, 12, 13], [12, 13, 14], [14, 2, 3],
];

export const STEEL_PLATE_SEQS: ReadonlyArray<readonly number[]> = [
  [2, 3], [3, 4], [4, 5], [5, 6], [6, 7], [7, 8], [8, 9], [9, 10], [10, 11], [11, 12], [12, 13], [13, 14], [14, 2],
];

/**
 * 枚举手牌中所有能压制 prev 的组合（prev 为 null 时枚举所有可主动打出的牌型）。
 *
 * 同一点数的多张牌只取“最前面 N 张”一种代表（例如手中有 4 张 8 时，对子只生成一种），
 * 以控制组合数量；各花色在规则上等价，这一裁剪不影响决策质量。
 */
/**
 * 计算某候选出牌对玩家手牌的“破坏程度”：
 * 若候选中的牌点数在手牌里可以单独成组（数量 ≥2），拆掉 1 张就会破坏该组合，惩罚随组内牌数增加。
 * 逢人配与王不参与组合破坏计算（王不成组，逢人配单列）。
 */
function breakPenalty(candidate: readonly Card[], hand: readonly Card[]): number {
  const byRank = new Map<number, number>();
  for (const c of hand) if (!c.isWild && c.suit !== 4) byRank.set(c.rank, (byRank.get(c.rank) ?? 0) + 1);
  let penalty = 0;
  for (const c of candidate) {
    if (c.isWild || c.suit === 4) continue;
    const count = byRank.get(c.rank) ?? 0;
    if (count >= 4) penalty += 40; // 拆炸弹
    else if (count === 3) penalty += 25; // 拆三张
    else if (count === 2) penalty += 12; // 拆对子
  }
  return penalty;
}

export function enumerateLegalMoves(hand: readonly Card[], prev: HandPattern | null, levelRank: number): RankedMove[] {
  const moves: RankedMove[] = [];
  const seen = new Set<string>();
  const sorted = [...hand].sort((a, b) => a.weight - b.weight || a.suit - b.suit || a.id - b.id);
  const wilds = sorted.filter((c) => c.isWild);
  const byRank = bucketByRank(sorted);
  const ranks = [...byRank.keys()].sort((a, b) => a - b);

  const push = (cards: Card[]): void => {
    if (cards.length === 0) return;
    const pattern = evaluateHand(cards, levelRank);
    if (pattern.type === "INVALID") return;
    if (prev && !canBeatPattern(pattern, prev)) return;
    const key = pattern.cards
      .map((c) => c.id)
      .sort((a, b) => a - b)
      .join(",");
    if (seen.has(key)) return;
    seen.add(key);
    const isBomb = getTypePriority(pattern.type) >= 3;
    moves.push({ cards: pattern.cards, pattern, isBomb });
  };

  const following = prev !== null;
  const want = (t: string): boolean => !following || prev!.type === t;

  // ---------- 单张 ----------
  if (want("SINGLE")) for (const c of sorted) push([c]);

  // ---------- 对子 ----------
  if (want("PAIR")) {
    for (const g of byRank.values()) {
      if (g.length >= 2) push(g.slice(0, 2));
      if (wilds.length >= 1) push([g[0]!, wilds[0]!]);
    }
    if (wilds.length >= 2) push([wilds[0]!, wilds[1]!]);
    const big = sorted.filter((c) => c.rank === 16);
    const small = sorted.filter((c) => c.rank === 15);
    if (big.length >= 2) push(big.slice(0, 2));
    if (small.length >= 2) push(small.slice(0, 2));
  }

  // ---------- 三张 ----------
  if (want("TRIPLE")) {
    for (const g of byRank.values()) {
      if (g.length >= 3) push(g.slice(0, 3));
      if (wilds.length >= 1 && g.length >= 2) push([g[0]!, g[1]!, wilds[0]!]);
      if (wilds.length >= 2 && g.length >= 1) push([g[0]!, wilds[0]!, wilds[1]!]);
    }
  }

  // ---------- 三带二 ----------
  if (want("FULL_HOUSE")) {
    for (const tripleRank of ranks) {
      const tb = byRank.get(tripleRank)!;
      const triples: Card[][] = [];
      if (tb.length >= 3) triples.push(tb.slice(0, 3));
      if (wilds.length >= 1 && tb.length >= 2) triples.push([tb[0]!, tb[1]!, wilds[0]!]);
      if (wilds.length >= 2 && tb.length >= 1) triples.push([tb[0]!, wilds[0]!, wilds[1]!]);
      for (const triple of triples) {
        const used = triple.filter((c) => c.isWild).length;
        const restWilds = wilds.slice(used);
        for (const pairRank of ranks) {
          if (pairRank === tripleRank) continue;
          const pb = byRank.get(pairRank)!;
          if (pb.length >= 2) push([...triple, pb[0]!, pb[1]!]);
          else if (pb.length === 1 && restWilds.length >= 1) push([...triple, pb[0]!, restWilds[0]!]);
        }
      }
    }
  }

  // ---------- 顺子（固定 5 张；同花色时会被评估为同花顺） ----------
  if (want("STRAIGHT") || want("STRAIGHT_FLUSH")) {
    for (const seq of STRAIGHT_SEQS) {
      // 枚举“每个点位取 1 张普通牌 or 由逢人配顶替”的所有方案
      const choice: Array<Card | null> = new Array(5).fill(null);
      const rec = (idx: number, wildUsed: number): void => {
        if (wildUsed > wilds.length) return;
        if (idx === 5) {
          const cards: Card[] = [];
          let w = 0;
          for (const c of choice) cards.push(c ?? wilds[w++]!);
          push(cards);
          return;
        }
        const bucket = byRank.get(seq[idx]!);
        if (bucket && bucket.length > 0) {
          // 同点数不同花色都要尝试（影响是否能成同花顺）
          for (const c of bucket) {
            choice[idx] = c;
            rec(idx + 1, wildUsed);
          }
        }
        choice[idx] = null;
        rec(idx + 1, wildUsed + 1);
      };
      rec(0, 0);
    }
  }

  // ---------- 三连对（固定 3 对） ----------
  if (want("TRIPLE_PAIR")) {
    for (const seq of TRIPLE_PAIR_SEQS) {
      const buckets = seq.map((r) => byRank.get(r) ?? []);
      for (let wTotal = 0; wTotal <= wilds.length; wTotal++) {
        // 分配 wTotal 个逢人配到 3 个点位：每点位缺口 = 2 - 普通牌数
        const deficits = buckets.map((b) => Math.max(0, 2 - Math.min(2, b.length)));
        const totalDeficit = deficits.reduce((a, b) => a + b, 0);
        if (totalDeficit !== wTotal) continue;
        const final: Card[] = [];
        let wIdx = 0;
        buckets.forEach((b, i) => {
          final.push(...b.slice(0, 2));
          for (let x = 0; x < deficits[i]!; x++) final.push(wilds[wIdx++]!);
        });
        push(final);
      }
    }
  }

  // ---------- 钢板（固定 2 组三张） ----------
  if (want("STEEL_PLATE")) {
    for (const seq of STEEL_PLATE_SEQS) {
      const buckets = seq.map((r) => byRank.get(r) ?? []);
      for (let wTotal = 0; wTotal <= wilds.length; wTotal++) {
        const deficits = buckets.map((b) => Math.max(0, 3 - Math.min(3, b.length)));
        const totalDeficit = deficits.reduce((a, b) => a + b, 0);
        if (totalDeficit !== wTotal) continue;
        const final: Card[] = [];
        let wIdx = 0;
        buckets.forEach((b, i) => {
          final.push(...b.slice(0, 3));
          for (let x = 0; x < deficits[i]!; x++) final.push(wilds[wIdx++]!);
        });
        push(final);
      }
    }
  }

  // ---------- 炸弹（4..10 张） ----------
  for (const g of byRank.values()) {
    if (g.length >= 4) push(g.slice(0, Math.min(g.length, 10)));
    for (let w = 1; w <= wilds.length; w++) {
      const total = g.length + w;
      if (total >= 4 && total <= 10) push([...g.slice(0, Math.min(g.length, 10 - w)), ...wilds.slice(0, w)]);
    }
  }
  {
    const big = sorted.filter((c) => c.rank === 16);
    const small = sorted.filter((c) => c.rank === 15);
    if (big.length === 2 && small.length === 2) push([...big, ...small]);
  }

  moves.sort(compareMoves);
  return moves;
}

/**
 * 提示打分与排序（供“一键提示”使用，区别于 compareMoves 的基础排序）：
 *  - 跟牌：能压制即可，在此基础上尽量少破坏组合；优先出更小权重（省大牌）；
 *  - 自由出牌：优先出能减少手数、且不破坏组合的牌组；炸弹强惩罚；
 *  - 逢人配优先用于凑炸弹/同花顺这类高价值目标，而不是当作普通单牌打出去。
 */
export function rankHints(moves: readonly RankedMove[], hand: readonly Card[], prev: HandPattern | null): RankedMove[] {
  const scored = moves.map((m) => {
    let score = 100;
    const penalty = breakPenalty(m.cards, hand);
    score -= penalty;
    if (m.isBomb) score -= 60;
    // 常规牌型里，出牌组越长越好（一次清掉更多牌、减少手数）
    if (!m.isBomb) score += Math.min(m.cards.length * 6, 30);
    // 优先打出小权重，把大牌留在手里
    if (!m.isBomb) score -= m.pattern.mainWeight;
    // 若候选包含逢人配但不是炸弹/同花顺：把百搭当普通牌用是浪费，惩罚
    const usesWild = m.cards.some((c) => c.isWild);
    if (usesWild && !m.isBomb && m.pattern.type !== "STRAIGHT_FLUSH") score -= 30;
    if (prev && !m.isBomb && m.pattern.mainWeight === prev.mainWeight + 1) score += 5; // 最小压制
    return { ...m, hintScore: score };
  });
  return scored.sort((a, b) => (b.hintScore ?? 0) - (a.hintScore ?? 0));
}

/** 排序：非炸弹优先；同类按权重升序；炸弹按等级、张数、权重升序 */
export function compareMoves(a: RankedMove, b: RankedMove): number {
  if (a.isBomb !== b.isBomb) return a.isBomb ? 1 : -1;
  if (a.isBomb) {
    const pa = getTypePriority(a.pattern.type);
    const pb = getTypePriority(b.pattern.type);
    if (pa !== pb) return pa - pb;
    if (a.pattern.length !== b.pattern.length) return a.pattern.length - b.pattern.length;
  } else if (a.pattern.type !== b.pattern.type) {
    return TYPE_ORDER.indexOf(a.pattern.type) - TYPE_ORDER.indexOf(b.pattern.type);
  }
  if (a.pattern.mainWeight !== b.pattern.mainWeight) return a.pattern.mainWeight - b.pattern.mainWeight;
  return a.cards.length - b.cards.length;
}

const TYPE_ORDER = ["SINGLE", "PAIR", "TRIPLE", "FULL_HOUSE", "STRAIGHT", "TRIPLE_PAIR", "STEEL_PLATE", "STRAIGHT_FLUSH"];

/** 一键提示：按智能策略（保护组合、优先减少手数、避免拆牌）排序的候选组合 id 列表 */
export function hintMoves(hand: readonly Card[], prev: HandPattern | null, levelRank: number, limit = 10): number[][] {
  const moves = rankHints(enumerateLegalMoves(hand, prev, levelRank), hand, prev);
  return moves.slice(0, limit).map((m) => m.cards.map((c) => c.id));
}
