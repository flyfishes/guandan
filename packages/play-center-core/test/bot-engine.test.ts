import { describe, expect, it } from "vitest";
import type { Card, PatternType } from "../src/types.js";
import { enumerateLegalMoves, hintMoves, compareMoves } from "../src/moves.js";
import { evaluateHand, canBeatPattern } from "../src/evaluator.js";
import { buildUnseenCounter, decidePlay, decideReturn, decideTribute, decomposeHand, evaluateHandScore } from "../src/bot-engine.js";
import { createDeck } from "../src/deck.js";
import { PlayCenterEngine } from "../src/state-machine.js";

let nextId = 20000;
function C(rank: number, suit = 3, levelRank = 5): Card {
  const s = rank >= 15 ? 4 : suit;
  const weight = rank === 16 ? 17 : rank === 15 ? 16 : rank === levelRank ? 15 : rank;
  return { id: nextId++, suit: s as Card["suit"], rank, weight, isWild: s === 2 && rank === levelRank };
}
const W = (level = 5) => C(level, 2, level);

describe("enumerateLegalMoves", () => {
  it("自由出牌：枚举结果全部是合法牌型且无重复", () => {
    const deck = createDeck(5, true, 99);
    const hand = deck.slice(0, 27);
    const moves = enumerateLegalMoves(hand, null, 5);
    expect(moves.length).toBeGreaterThan(0);
    const keys = new Set<string>();
    for (const m of moves) {
      expect(m.pattern.type).not.toBe("INVALID");
      expect(m.cards.length).toBe(m.pattern.length);
      keys.add(m.cards.map((c) => c.id).sort((a, b) => a - b).join(","));
    }
    expect(keys.size).toBe(moves.length);
  });

  it("跟牌：所有结果都能压制上家且与上家同类型（或为炸弹）", () => {
    const hand = [C(3), C(4), C(5), C(9), C(9, 1), C(14), C(14, 1), C(14, 0), C(14, 2, 3), W()];
    const prev = evaluateHand([C(6)], 5);
    const moves = enumerateLegalMoves(hand, prev, 5);
    expect(moves.length).toBeGreaterThan(0);
    for (const m of moves) expect(canBeatPattern(m.pattern, prev)).toBe(true);
    // 单张 3、4、5 不能管 6，不应出现
    expect(moves.every((m) => m.isBomb || m.pattern.mainWeight > 6)).toBe(true);
  });

  it("无法压制时返回空数组", () => {
    const hand = [C(3), C(4)];
    const prev = evaluateHand([C(16)], 5);
    expect(enumerateLegalMoves(hand, prev, 5)).toHaveLength(0);
  });

  it("排序：常规牌型权重升序，炸弹排最后", () => {
    const hand = [C(14), C(9), C(3), C(7), C(7, 1), C(7, 0), C(7, 2, 3)];
    const moves = enumerateLegalMoves(hand, null, 5);
    const nonBomb = moves.filter((m) => !m.isBomb);
    const bombs = moves.filter((m) => m.isBomb);
    expect(nonBomb.length).toBeGreaterThan(0);
    expect(bombs.length).toBeGreaterThan(0);
    expect(moves.slice(0, nonBomb.length)).toEqual(nonBomb);
    expect(moves.slice(nonBomb.length)).toEqual(bombs);
  });

  it("compareMoves 稳定排序", () => {
    const a = { cards: [C(3)], pattern: evaluateHand([C(3)], 5), isBomb: false };
    const b = { cards: [C(4)], pattern: evaluateHand([C(4)], 5), isBomb: false };
    expect(compareMoves(a, b)).toBeLessThan(0);
    expect(compareMoves(b, a)).toBeGreaterThan(0);
  });

  it("顺子枚举包含 A-2-3-4-5 与 10-J-Q-K-A", () => {
    // 混合花色，避免被识别为同花顺
    const hand = [C(14), C(2, 1), C(3), C(4, 1), C(5), C(10, 1), C(11), C(12, 1), C(13)];
    const moves = enumerateLegalMoves(hand, null, 5);
    const straights = moves.filter((m) => m.pattern.type === "STRAIGHT");
    expect(straights.some((m) => m.pattern.mainWeight === 5)).toBe(true);
    expect(straights.some((m) => m.pattern.mainWeight === 14)).toBe(true);
  });

  it("逢人配参与顺子枚举", () => {
    const hand = [C(3), C(4), C(5, 1), C(6), W()];
    const moves = enumerateLegalMoves(hand, null, 5);
    const straights = moves.filter((m) => m.pattern.type === "STRAIGHT");
    expect(straights.some((m) => m.pattern.mainWeight === 7)).toBe(true);
  });

  it("三连对与钢板枚举", () => {
    const hand = [C(4), C(4, 1), C(5), C(5, 1), C(6), C(6, 1)];
    const moves = enumerateLegalMoves(hand, null, 5);
    expect(moves.some((m) => m.pattern.type === "TRIPLE_PAIR")).toBe(true);
    const hand2 = [C(4), C(4, 1), C(4, 0), C(5), C(5, 1), C(5, 0)];
    const moves2 = enumerateLegalMoves(hand2, null, 5);
    expect(moves2.some((m) => m.pattern.type === "STEEL_PLATE")).toBe(true);
  });

  it("三带二枚举", () => {
    const hand = [C(9), C(9, 1), C(9, 0), C(4), C(4, 1)];
    const moves = enumerateLegalMoves(hand, null, 5);
    const fh = moves.filter((m) => m.pattern.type === "FULL_HOUSE");
    expect(fh.length).toBeGreaterThan(0);
    expect(fh[0]!.pattern.mainWeight).toBe(9);
  });

  it("hintMoves 返回 id 列表且受 limit 限制", () => {
    const hand = createDeck(5, true, 3).slice(0, 27);
    const hints = hintMoves(hand, null, 5, 3);
    expect(hints).toHaveLength(3);
    for (const h of hints) for (const id of h) expect(hand.some((c) => c.id === id)).toBe(true);
  });
});

describe("decomposeHand / evaluateHandScore", () => {
  it("拆解覆盖全部手牌且无重复", () => {
    for (let seed = 1; seed <= 20; seed++) {
      const hand = createDeck(5, true, seed).slice(0, 27);
      const groups = decomposeHand(hand, 5);
      const ids = groups.flatMap((g) => g.cards.map((c) => c.id));
      expect(ids.sort((a, b) => a - b)).toEqual(hand.map((c) => c.id).sort((a, b) => a - b));
      for (const g of groups) expect(evaluateHand(g.cards, 5).type).not.toBe("INVALID");
    }
  });

  it("炸弹多的手牌估值更高", () => {
    const withBomb = [C(9), C(9, 1), C(9, 0), C(9, 2, 3), C(3), C(4), C(5)];
    const noBomb = [C(9), C(9, 1), C(9, 0), C(10, 2, 3), C(3), C(4), C(5)];
    expect(evaluateHandScore(withBomb, 5)).toBeGreaterThan(evaluateHandScore(noBomb, 5));
  });

  it("轮次少的手牌估值更高", () => {
    const compact = [C(9), C(9, 1), C(9, 0), C(4), C(4, 1)];
    const scattered = [C(9), C(10, 1), C(11, 0), C(4), C(6, 1)];
    expect(evaluateHandScore(compact, 5)).toBeGreaterThan(evaluateHandScore(scattered, 5));
  });
});

describe("buildUnseenCounter", () => {
  it("扣除已出牌与自己手牌后数量正确", () => {
    const played = [C(3), C(3, 1)];
    const mine = [C(16)];
    const counter = buildUnseenCounter(played, mine, 5);
    expect(counter[3]).toBe(6); // 8 - 2
    expect(counter[17]).toBe(1); // 2 - 1
    expect(counter[15]).toBe(8);
    expect(counter[2]).toBe(8);
  });
});

describe("Bot 进还贡决策", () => {
  it("进贡选择合法最大牌", () => {
    const hand = [C(14), C(13), C(16), C(4)];
    expect(decideTribute(hand, 5).rank).toBe(16);
  });
  it("还贡选择合法牌", () => {
    const hand = [C(16), C(14), C(11), C(3)];
    const r = decideReturn(hand, 5);
    expect(r.rank).toBe(3);
  });
  it("全大牌兜底还最小牌", () => {
    const hand = [C(16), C(14), C(11)];
    expect(decideReturn(hand, 5).rank).toBe(11);
  });
});

describe("Bot 出牌决策", () => {
  function engineWithHand(hand: Card[], seatNo = 0, difficulty: "EASY" | "MEDIUM" | "MASTER" = "MEDIUM") {
    const seats = [0, 1, 2, 3].map((i) => ({ userId: `b${i}`, isBot: true, difficulty }));
    const e = new PlayCenterEngine("m", "r", seats, { rng: () => 0.1, now: () => 0 });
    e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: seatNo });
    const ctx = e.getContext() as unknown as { hands: Record<number, Card[]> };
    ctx.hands[seatNo] = hand;
    return e;
  }

  it("自由领牌不出炸弹，优先出小牌", () => {
    const hand = [C(3), C(4), C(9), C(9, 1), C(9, 0), C(9, 2, 3)];
    const e = engineWithHand(hand);
    const d = decidePlay(0, { ctx: e.getContext(), playedCards: [], rng: () => 0.1 });
    expect(d.isPass).toBe(false);
    const pat = evaluateHand(hand.filter((c) => d.cardIds.includes(c.id)), 5);
    expect(pat.type).not.toMatch(/^BOMB/);
    expect(pat.mainWeight).toBeLessThanOrEqual(4);
  });

  it("残局冲刺：只剩两手时先出小的", () => {
    const hand = [C(3), C(16)];
    const e = engineWithHand(hand);
    const d = decidePlay(0, { ctx: e.getContext(), playedCards: [], rng: () => 0.1 });
    expect(d.cardIds).toEqual([hand[0]!.id]);
  });

  it("队友出大牌时不顶（MEDIUM）", () => {
    const hand = [C(16), C(3)];
    const e = engineWithHand(hand);
    // 模拟队友（座位 2）出了 A
    const ctx = e.getContext() as unknown as Record<string, unknown>;
    ctx.lastTrickWinnerSeat = 2;
    ctx.lastTrickPattern = evaluateHand([C(14)], 5);
    const d = decidePlay(0, { ctx: ctx as never, playedCards: [], rng: () => 0.1 });
    expect(d.isPass).toBe(true);
  });

  it("对手剩牌少时用大牌压制（MEDIUM）", () => {
    const hand = [C(16), C(3)];
    const e = engineWithHand(hand);
    const ctx = e.getContext() as unknown as Record<string, unknown>;
    ctx.lastTrickWinnerSeat = 1;
    ctx.lastTrickPattern = evaluateHand([C(10)], 5);
    (ctx.hands as Record<number, Card[]>)[1] = [C(4)];
    const d = decidePlay(0, { ctx: ctx as never, playedCards: [], rng: () => 0.1 });
    expect(d.isPass).toBe(false);
    expect(d.cardIds).toEqual([hand[0]!.id]);
  });

  it("无法压制时过牌", () => {
    const hand = [C(3)];
    const e = engineWithHand(hand);
    const ctx = e.getContext() as unknown as Record<string, unknown>;
    ctx.lastTrickWinnerSeat = 1;
    ctx.lastTrickPattern = evaluateHand([C(16)], 5);
    const d = decidePlay(0, { ctx: ctx as never, playedCards: [], rng: () => 0.1 });
    expect(d.isPass).toBe(true);
  });

  it("EASY 对队友出牌有 50% 概率跟牌", () => {
    const hand = [C(16), C(3)];
    const e = engineWithHand(hand, 0, "EASY");
    const ctx = e.getContext() as unknown as Record<string, unknown>;
    ctx.lastTrickWinnerSeat = 2;
    ctx.lastTrickPattern = evaluateHand([C(14)], 5);
    // rng() < 0.5 → 过牌；否则尝试跟牌
    const pass = decidePlay(0, { ctx: ctx as never, playedCards: [], rng: () => 0.1 });
    const follow = decidePlay(0, { ctx: ctx as never, playedCards: [], rng: () => 0.9 });
    expect(pass.isPass).toBe(true);
    expect(follow.isPass).toBe(false);
  });
});

describe("性能指标（doc/Algorithm.md 第五节）", () => {
  it("牌型识别平均 < 0.5ms", () => {
    const deck = createDeck(5, true, 1);
    const samples: Card[][] = [];
    for (let i = 0; i < 200; i++) samples.push(deck.slice(i % 50, (i % 50) + 5));
    const t0 = performance.now();
    for (let i = 0; i < 2000; i++) evaluateHand(samples[i % samples.length]!, 5);
    const avg = (performance.now() - t0) / 2000;
    expect(avg).toBeLessThan(0.5);
  });

  it("AI 单步决策平均 < 15ms", () => {
    const seats = [0, 1, 2, 3].map((i) => ({ userId: `b${i}`, isBot: true, difficulty: "MASTER" as const }));
    const e = new PlayCenterEngine("m", "r", seats, { rng: () => 0.5, now: () => 0 });
    e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 0 });
    const ctx = e.getContext();
    const t0 = performance.now();
    const n = 50;
    for (let i = 0; i < n; i++) decidePlay(0, { ctx, playedCards: [], rng: () => 0.5 });
    const avg = (performance.now() - t0) / n;
    expect(avg).toBeLessThan(15);
  });
});
