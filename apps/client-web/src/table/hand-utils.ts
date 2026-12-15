/**
 * 纵列式智能理牌与选牌逻辑（纯函数）。对应 doc/ui.md 第二、三节。
 * 客户端只做展示层预览；牌型识别结果最终以 Host 为准。
 */
import type { CardDto, HandPatternDto } from "@guandan/protocol";
import { evaluateHand, type Card, type PatternType } from "@guandan/play-center-core";

export function toCoreCard(c: CardDto): Card {
  return { id: c.id, suit: c.suit, rank: c.rank, weight: c.weight, isWild: c.isWild };
}

export function toDtoCards(cards: Card[]): CardDto[] {
  return cards.map((c) => ({ id: c.id, suit: c.suit, rank: c.rank, weight: c.weight, isWild: c.isWild }));
}

/** 预览所选牌的牌型（与 Host 同一套评估函数，保证“将出：四炸”提示一致） */
export function previewPattern(selected: CardDto[], levelRank: number): HandPatternDto | null {
  if (selected.length === 0) return null;
  const p = evaluateHand(selected.map(toCoreCard), levelRank);
  return { type: p.type, mainWeight: p.mainWeight, length: p.length, cards: toDtoCards(p.cards) };
}

// ==================== 手动组牌（用户需求：人工选牌 → 组牌成整体 → 可恢复打散） ====================

/** 一个手动组合：用户选中的若干张牌，命名后作为整体展示与选择 */
export interface CardGroup {
  id: number;
  /** 展示名（如“顺子”“三带二”），可由识别自动给出，也可保留默认 */
  label: string;
  cardIds: number[];
}

/** 用已选中的牌创建组合；返回 null 表示选中数量不足（至少 2 张） */
export function createGroup(groups: readonly CardGroup[], selectedIds: readonly number[], nextId: number, label?: string): { groups: CardGroup[]; group: CardGroup } | null {
  if (selectedIds.length < 2) return null;
  const ids = [...selectedIds].sort((a, b) => a - b);
  // 同一张牌不能属于两个组合
  const filtered = groups.filter((g) => !g.cardIds.some((id) => ids.includes(id)));
  const group: CardGroup = { id: nextId, label: label ?? `组合${nextId}`, cardIds: ids };
  return { groups: [...filtered, group], group };
}

/** 恢复（打散）：把一个组合的牌还原为普通牌；返回剩余组合 */
export function dissolveGroup(groups: readonly CardGroup[], groupId: number): CardGroup[] {
  return groups.filter((g) => g.id !== groupId);
}

/** 全部恢复 */
export function dissolveAll(groups: readonly CardGroup[]): CardGroup[] {
  return [];
}

/** 牌是否已被某个组合收编（渲染时归入组合列） */
export function cardInAnyGroup(groups: readonly CardGroup[], cardId: number): boolean {
  return groups.some((g) => g.cardIds.includes(cardId));
}

/** 组合整列是否全部选中（用于“整体选中/取消”的切换判断） */
export function groupFullySelected(groups: readonly CardGroup[], groupId: number, selectedIds: readonly number[]): boolean {
  const g = groups.find((x) => x.id === groupId);
  if (!g) return false;
  return g.cardIds.every((id) => selectedIds.includes(id));
}

/**
 * 组合后的理牌视图：已组合的牌按组合成列（置左，按创建顺序），其余**重新走一遍默认理牌**。
 *
 * 重新理牌而不只是从旧列里删牌，是为了修正：从自动识别的炸弹/同花顺里抽走 1 张
 * 与别的牌组队后，原来那一列剩下的牌不应继续带“四炸/同花顺”标签
 * （例如 4 张 9 被抽走 1 张 → 剩 3 张 9 只是三张，不再是四炸，DECISIONS I90）。
 */
export function buildGroupedColumns(hand: CardDto[], levelRank: number, groups: readonly CardGroup[]): HandColumn[] {
  const groupedIds = new Set<number>();
  const groupCols: HandColumn[] = [];
  for (const g of groups) {
    const cards = g.cardIds.map((id) => hand.find((c) => c.id === id)).filter((c): c is CardDto => !!c);
    if (cards.length === 0) continue; // 该组合的牌已出完（出牌后自动失效由调用方清理）
    cards.forEach((c) => groupedIds.add(c.id));
    groupCols.push({ label: g.label, cards });
  }
  // 未组合的牌重新默认理牌：炸弹/同花顺等自动标签按“剩余的牌”重新识别（组不成立时标签自然消失）
  const rest = sortHandDefault(
    hand.filter((c) => !groupedIds.has(c.id)),
    levelRank,
  );
  return [...groupCols, ...rest];
}

/** 出牌后清理：把不再在手牌里的牌的组合剔除；空组合删除 */
export function pruneGroups(groups: readonly CardGroup[], hand: readonly CardDto[]): CardGroup[] {
  const ids = new Set(hand.map((c) => c.id));
  return groups
    .map((g) => ({ ...g, cardIds: g.cardIds.filter((id) => ids.has(id)) }))
    .filter((g) => g.cardIds.length >= 2);
}

export interface HandColumn {
  /** 组合标签：炸弹/同花顺等；常规归列为 null */
  label: string | null;
  cards: CardDto[];
}

const BOMB_LABEL: Record<string, string> = {
  KING_BOMB: "天王炸",
  BOMB_8_PLUS: "八炸",
  BOMB_7: "七炸",
  BOMB_6: "六炸",
  BOMB_5: "五炸",
  BOMB_4: "四炸",
  STRAIGHT_FLUSH: "同花顺",
};

/**
 * 默认自动理牌（ui.md 二.1）：
 *  1. 天王炸 / 炸弹 / 同花顺自动提取到最左，按牌力从大到小
 *  2. 逢人配紧随其后独立成列
 *  3. 其余按逻辑权重降序归列（同权重同一列）
 */
export function sortHandDefault(hand: CardDto[], levelRank: number): HandColumn[] {
  const rest = [...hand];
  const groups: HandColumn[] = [];

  // 天王炸
  const big = rest.filter((c) => c.rank === 16);
  const small = rest.filter((c) => c.rank === 15);
  if (big.length >= 2 && small.length >= 2) {
    const cards = [...big.slice(0, 2), ...small.slice(0, 2)];
    groups.push({ label: "天王炸", cards });
    removeAll(rest, cards);
  }
  // 同点数炸弹（≥4 张同点，或 3 张 + 逢人配可成炸）
  const byRank = new Map<number, CardDto[]>();
  for (const c of rest) {
    if (c.rank >= 15) continue;
    const arr = byRank.get(c.rank) ?? [];
    arr.push(c);
    byRank.set(c.rank, arr);
  }
  const bombs: Array<{ rank: number; cards: CardDto[] }> = [];
  for (const [rank, bucket] of byRank) {
    if (bucket.length >= 4) bombs.push({ rank, cards: bucket.slice() });
  }
  bombs.sort((a, b) => weightOf(b.rank, levelRank) - weightOf(a.rank, levelRank));
  for (const b of bombs) {
    groups.push({ label: BOMB_LABEL[b.cards.length >= 8 ? "BOMB_8_PLUS" : `BOMB_${Math.min(8, b.cards.length)}`] ?? "炸弹", cards: b.cards });
    removeAll(rest, b.cards);
  }
  // 同花顺（简单贪心，每个花色各找一次）
  for (const suit of [3, 2, 1, 0] as const) {
    const suited = rest.filter((c) => c.suit === suit && c.rank <= 14).sort((a, b) => a.rank - b.rank);
    const wilds = rest.filter((c) => c.isWild);
    const best = findStraightFlush(suited, wilds, levelRank);
    if (best) {
      groups.push({ label: "同花顺", cards: best });
      removeAll(rest, best);
    }
  }
  // 逢人配
  const wilds = rest.filter((c) => c.isWild);
  if (wilds.length > 0) {
    groups.push({ label: "逢人配", cards: wilds });
    removeAll(rest, wilds);
  }
  // 常规按权重归列
  const byWeight = new Map<number, CardDto[]>();
  for (const c of rest) {
    const arr = byWeight.get(c.weight) ?? [];
    arr.push(c);
    byWeight.set(c.weight, arr);
  }
  const weights = [...byWeight.keys()].sort((a, b) => b - a);
  for (const w of weights) groups.push({ label: null, cards: byWeight.get(w)! });

  return groups;
}

function weightOf(rank: number, levelRank: number): number {
  return rank === levelRank ? 15 : rank;
}

function removeAll(pool: CardDto[], cards: CardDto[]): void {
  for (const c of cards) {
    const i = pool.findIndex((x) => x.id === c.id);
    if (i >= 0) pool.splice(i, 1);
  }
}

function findStraightFlush(suited: CardDto[], wilds: CardDto[], levelRank: number): CardDto[] | null {
  const seqs = [
    [10, 11, 12, 13, 14], [9, 10, 11, 12, 13], [8, 9, 10, 11, 12], [7, 8, 9, 10, 11], [6, 7, 8, 9, 10],
    [5, 6, 7, 8, 9], [4, 5, 6, 7, 8], [3, 4, 5, 6, 7], [2, 3, 4, 5, 6], [14, 2, 3, 4, 5],
  ];
  for (const seq of seqs) {
    const picked: CardDto[] = [];
    let needWild = 0;
    for (const r of seq) {
      const c = suited.find((x) => x.rank === r && !picked.includes(x));
      if (c) picked.push(c);
      else needWild++;
    }
    if (needWild <= wilds.length) {
      const cards = [...picked, ...wilds.slice(0, needWild)];
      const p = evaluateHand(cards.map(toCoreCard), levelRank);
      if (p.type === "STRAIGHT_FLUSH") return cards;
    }
  }
  return null;
}

/** 扁平化列为一维手牌顺序 */
export function flattenColumns(columns: HandColumn[]): CardDto[] {
  return columns.flatMap((c) => c.cards);
}

/** 切换单张选中 */
export function toggleSelected(selected: number[], id: number): number[] {
  return selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id];
}

/** 整列全选/取消 */
export function toggleColumn(selected: number[], column: CardDto[]): number[] {
  const ids = column.map((c) => c.id);
  const allSelected = ids.every((id) => selected.includes(id));
  return allSelected ? selected.filter((x) => !ids.includes(x)) : [...new Set([...selected, ...ids])];
}

/** 滑动连选：若跨越 ≥5 列且能凑成顺子，则每列只取 1 张（智能吸附） */
export function smartRangeSelect(selected: number[], columns: HandColumn[], fromIdx: number, toIdx: number, levelRank: number): number[] {
  const [a, b] = fromIdx <= toIdx ? [fromIdx, toIdx] : [toIdx, fromIdx];
  const span = columns.slice(a, b + 1);
  if (span.length >= 5) {
    const one = span.map((col) => col.cards[0]!).filter(Boolean);
    if (one.length === 5) {
      const p = evaluateHand(one.map(toCoreCard), levelRank);
      if (p.type === "STRAIGHT" || p.type === "STRAIGHT_FLUSH") return [...new Set([...selected, ...one.map((c) => c.id)])];
    }
    if (span.length === 3) {
      const two = span.flatMap((col) => col.cards.slice(0, 2));
      if (two.length === 6) {
        const p = evaluateHand(two.map(toCoreCard), levelRank);
        if (p.type === "TRIPLE_PAIR") return [...new Set([...selected, ...two.map((c) => c.id)])];
      }
    }
  }
  return [...new Set([...selected, ...span.flatMap((col) => col.cards.map((c) => c.id))])];
}

/** 牌面可读名 */
export function cardLabel(c: CardDto): string {
  if (c.rank === 16) return "大王";
  if (c.rank === 15) return "小王";
  const suits = ["♦", "♣", "♥", "♠"];
  const r = c.rank === 14 ? "A" : c.rank === 13 ? "K" : c.rank === 12 ? "Q" : c.rank === 11 ? "J" : String(c.rank);
  return `${suits[c.suit]}${r}`;
}

export function suitSymbol(suit: number): string {
  return ["♦", "♣", "♥", "♠", "🃏"][suit] ?? "";
}

export function rankLabel(rank: number): string {
  return rank === 14 ? "A" : rank === 13 ? "K" : rank === 12 ? "Q" : rank === 11 ? "J" : rank === 15 ? "小王" : rank === 16 ? "大王" : String(rank);
}

export const PATTERN_LABEL: Record<string, string> = {
  SINGLE: "单张",
  PAIR: "对子",
  TRIPLE: "三张",
  FULL_HOUSE: "三带二",
  STRAIGHT: "顺子",
  TRIPLE_PAIR: "三连对",
  STEEL_PLATE: "钢板",
  STRAIGHT_FLUSH: "同花顺",
  BOMB_4: "四炸",
  BOMB_5: "五炸",
  BOMB_6: "六炸",
  BOMB_7: "七炸",
  BOMB_8_PLUS: "八炸",
  KING_BOMB: "天王炸",
  INVALID: "非法牌型",
};

export function isRed(suit: number): boolean {
  return suit === 0 || suit === 2;
}

export type { PatternType };
