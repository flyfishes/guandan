/**
 * 108 张牌初始化、洗牌（可复现）、级牌权重与红桃“逢人配”。
 * 对应 doc/Algorithm.md 第一节。
 */
import type { Card, Suit } from "./types.js";

/** 计算单张牌在当前级牌下的逻辑权重 */
export function calcCardWeight(rank: number, levelRank: number): number {
  if (rank === 16) return 17; // 大王
  if (rank === 15) return 16; // 小王
  if (rank === levelRank) return 15; // 级牌
  return rank;
}

/** 判断某张牌在给定级牌下是否为逢人配（红桃级牌） */
export function isWildCard(suit: Suit, rank: number, levelRank: number): boolean {
  return suit === 2 && rank === levelRank;
}

/**
 * 生成一副完整牌堆（108 张，id 固定为 0..107）。
 * 不洗牌时 id 顺序为：两副牌各 54 张，每副按 rank(2..14) × suit(0..3)，再小王、大王。
 */
export function createDeck(levelRank: number, doShuffle = true, seed?: number): Card[] {
  const deck: Card[] = [];
  let id = 0;
  for (let copy = 0; copy < 2; copy++) {
    for (let rank = 2; rank <= 14; rank++) {
      for (let suit = 0; suit <= 3; suit++) {
        deck.push({
          id: id++,
          suit: suit as Suit,
          rank,
          weight: calcCardWeight(rank, levelRank),
          isWild: isWildCard(suit as Suit, rank, levelRank),
        });
      }
    }
    deck.push({ id: id++, suit: 4, rank: 15, weight: calcCardWeight(15, levelRank), isWild: false });
    deck.push({ id: id++, suit: 4, rank: 16, weight: calcCardWeight(16, levelRank), isWild: false });
  }
  if (doShuffle) {
    shuffleInPlace(deck, seed ?? Date.now());
  }
  return deck;
}

/** 线性同余伪随机数生成器（确定性，便于录像回放） */
export function createRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** 原地洗牌（Fisher-Yates），seed 相同则结果相同 */
export function shuffleInPlace<T>(items: T[], seed: number): T[] {
  const rand = createRng(seed);
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = items[i]!;
    items[i] = items[j]!;
    items[j] = tmp;
  }
  return items;
}

/**
 * 按权重/点数排序手牌（降序）：大王 → 小王 → 级牌 → A → K → ... → 2。
 * 同权重内按花色排序，保证顺序稳定。
 */
export function sortHandDescending(hand: Card[]): Card[] {
  return [...hand].sort((a, b) => b.weight - a.weight || a.suit - b.suit || a.id - b.id);
}

/** 牌的可读名称，如 "♥5" / "大王" */
export function cardName(card: Card): string {
  if (card.rank === 16) return "大王";
  if (card.rank === 15) return "小王";
  const suits = ["♦", "♣", "♥", "♠"];
  const rankText = card.rank === 14 ? "A" : card.rank === 13 ? "K" : card.rank === 12 ? "Q" : card.rank === 11 ? "J" : String(card.rank);
  return `${suits[card.suit]}${rankText}`;
}

export const RANK_LABEL: Record<number, string> = {
  2: "2", 3: "3", 4: "4", 5: "5", 6: "6", 7: "7", 8: "8", 9: "9", 10: "10",
  11: "J", 12: "Q", 13: "K", 14: "A", 15: "小王", 16: "大王",
};

/** 级牌数值可读化：14 显示为 A */
export function levelLabel(level: number): string {
  return level >= 14 ? "A" : String(level);
}
