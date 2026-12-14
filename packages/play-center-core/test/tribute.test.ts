import { describe, expect, it } from "vitest";
import type { Card } from "../src/types.js";
import {
  assignDoubleTributeTargets,
  firstLeaderAfterTribute,
  getEligibleReturnCards,
  getEligibleTributeCards,
  isAntiTribute,
} from "../src/tribute.js";

let nextId = 5000;
function C(rank: number, suit = 3, levelRank = 5): Card {
  const s = rank >= 15 ? 4 : suit;
  const weight = rank === 16 ? 17 : rank === 15 ? 16 : rank === levelRank ? 15 : rank;
  return { id: nextId++, suit: s as Card["suit"], rank, weight, isWild: s === 2 && rank === levelRank };
}
const W = (level = 5) => C(level, 2, level);

describe("进贡合法牌", () => {
  it("取手中权重最大的非逢人配牌", () => {
    const hand = [C(14), C(13), C(16), C(4)];
    const ids = getEligibleTributeCards(hand).map((c) => c.rank);
    expect(ids).toEqual([16]);
  });
  it("逢人配虽是最大牌也不可进贡，改为次大牌", () => {
    const hand = [W(), C(14), C(13)];
    const ids = getEligibleTributeCards(hand).map((c) => c.rank);
    expect(ids).toEqual([14]);
  });
  it("多张同权重的最大牌均可进贡", () => {
    const hand = [C(16), C(16), C(14)];
    expect(getEligibleTributeCards(hand)).toHaveLength(2);
  });
  it("手中只剩逢人配时退化为允许进贡（极端情况）", () => {
    const hand = [W()];
    expect(getEligibleTributeCards(hand)).toHaveLength(1);
  });
});

describe("还贡合法牌", () => {
  it("常规：牌点 ≤ 10 的非逢人配牌", () => {
    const hand = [C(10), C(11), C(14), W(), C(5, 3)];
    const r = getEligibleReturnCards(hand);
    expect(r.isFallback).toBe(false);
    expect(r.cards.map((c) => c.id).sort()).toEqual([hand[0]!.id, hand[4]!.id].sort());
  });
  it("牌点 ≤ 10 的普通级牌可以还", () => {
    const hand = [C(5, 3), C(13)];
    const r = getEligibleReturnCards(hand);
    expect(r.isFallback).toBe(false);
    expect(r.cards.map((c) => c.rank)).toEqual([5]);
  });
  it("兜底：全手牌均 > 10 时还权重最小的牌", () => {
    const hand = [C(16), C(14), C(11)];
    const r = getEligibleReturnCards(hand);
    expect(r.isFallback).toBe(true);
    expect(r.cards.map((c) => c.rank)).toEqual([11]);
  });
  it("红桃级牌不可还", () => {
    const hand = [W(10), C(11), C(12)];
    const r = getEligibleReturnCards(hand);
    expect(r.isFallback).toBe(true);
    expect(r.cards.map((c) => c.rank)).toEqual([11]);
  });
});

describe("抗贡判定", () => {
  it("单下：末游有两张大王则抗贡", () => {
    expect(isAntiTribute([C(16), C(16), C(3)], null)).toBe(true);
    expect(isAntiTribute([C(16), C(3)], null)).toBe(false);
  });
  it("双下：三游 + 末游合计两张大王则抗贡", () => {
    expect(isAntiTribute([C(16)], [C(16)])).toBe(true);
    expect(isAntiTribute([C(16), C(16)], [C(3)])).toBe(true);
    expect(isAntiTribute([C(16)], [C(3)])).toBe(false);
  });
});

describe("双下进贡配对", () => {
  it("贡牌不同点：牌大者给头游，牌小者给二游", () => {
    const r = assignDoubleTributeTargets(0, 2, [
      { fromSeat: 1, card: C(14) },
      { fromSeat: 3, card: C(16) },
    ]);
    expect(r).toEqual([
      { fromSeat: 3, toSeat: 0 },
      { fromSeat: 1, toSeat: 2 },
    ]);
  });
  it("贡牌同点：头游上家→头游，头游下家→二游", () => {
    // 头游=0：上家=1，下家=3
    const r = assignDoubleTributeTargets(0, 2, [
      { fromSeat: 1, card: C(14) },
      { fromSeat: 3, card: C(14, 1) },
    ]);
    expect(r).toEqual([
      { fromSeat: 1, toSeat: 0 },
      { fromSeat: 3, toSeat: 2 },
    ]);
  });
});

describe("进还贡后的首出权", () => {
  it("单下：末游（进贡者）先出", () => {
    expect(firstLeaderAfterTribute("SINGLE", 0, [{ fromSeat: 3, toSeat: 0, tributedCard: C(14) }])).toBe(3);
  });
  it("双下：贡牌大者先出", () => {
    const t = [
      { fromSeat: 1, toSeat: 2, tributedCard: C(13) },
      { fromSeat: 3, toSeat: 0, tributedCard: C(16) },
    ];
    expect(firstLeaderAfterTribute("DOUBLE", 0, t)).toBe(3);
  });
  it("双下：贡牌同点则头游的下家先出", () => {
    const t = [
      { fromSeat: 1, toSeat: 0, tributedCard: C(14) },
      { fromSeat: 3, toSeat: 2, tributedCard: C(14, 1) },
    ];
    // 头游=0，下家=3
    expect(firstLeaderAfterTribute("DOUBLE", 0, t)).toBe(3);
  });
});
