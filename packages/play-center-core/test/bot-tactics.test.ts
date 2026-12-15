/**
 * Bot 形势判断与配合决策测试（DECISIONS I88 / I89）。
 * 覆盖：上下家剩牌决策表、队友送牌/不顶、炸弹经济、记牌器（MASTER）、公开信息防作弊。
 */
import { describe, expect, it } from "vitest";
import type { Card } from "../src/types.js";
import { PlayCenterEngine } from "../src/state-machine.js";
import { decidePlay, observeForBot, evaluateSituation, decidePlayFromObservation } from "../src/bot-engine.js";
import { evaluateHand } from "../src/evaluator.js";

let nextId = 50000;
function C(rank: number, suit = 3, levelRank = 5): Card {
  const s = rank >= 15 ? 4 : suit;
  const weight = rank === 16 ? 17 : rank === 15 ? 16 : rank === levelRank ? 15 : rank;
  return { id: nextId++, suit: s as Card["suit"], rank, weight, isWild: s === 2 && rank === levelRank };
}

type Difficulty = "EASY" | "MEDIUM" | "MASTER";

function makeEngine(
  hand0: Card[],
  opts: { difficulty?: Difficulty; hands?: Record<number, Card[]>; leader?: number; rng?: number } = {},
) {
  const difficulty = opts.difficulty ?? "MEDIUM";
  const seats = [0, 1, 2, 3].map((i) => ({ userId: `b${i}`, isBot: true, difficulty }));
  const e = new PlayCenterEngine("m", "r", seats, { rng: () => opts.rng ?? 0.1, now: () => 0 });
  e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: opts.leader ?? 0 });
  const ctx = e.getContext() as unknown as { hands: Record<number, Card[]> };
  ctx.hands[0] = hand0;
  if (opts.hands) {
    for (const [s, cards] of Object.entries(opts.hands)) ctx.hands[Number(s)] = cards;
  }
  return e;
}

/** 模拟“某座位刚出了 prev 牌型”，让本座位（0）跟牌 */
function setupFollow(
  engine: ReturnType<typeof makeEngine>,
  winnerSeat: number,
  prevCards: Card[],
  partnerCards?: Card[],
) {
  const ctx = engine.getContext() as unknown as Record<string, unknown>;
  ctx.lastTrickWinnerSeat = winnerSeat;
  ctx.lastTrickPattern = evaluateHand(prevCards, 5);
  if (partnerCards) (ctx.hands as Record<number, Card[]>)[winnerSeat] = partnerCards;
}

function decisionFor(engine: ReturnType<typeof makeEngine>) {
  return decidePlay(0, { ctx: engine.getContext(), rng: () => 0.1 });
}

function playedCards(decision: { cardIds: number[] }, hand: Card[]): Card[] {
  return hand.filter((c) => decision.cardIds.includes(c.id));
}

describe("BotObservation / Situation（公开信息）", () => {
  it("观察对象不含他人手牌内容，只有剩牌数/名次/最近牌型", () => {
    const e = makeEngine([C(3), C(4)], { hands: { 1: [C(5), C(6)], 2: [C(7)], 3: [C(8)] } });
    const obs = observeForBot(e.getContext(), 0);
    expect(obs.hand.map((c) => c.id)).toEqual(e.getContext().hands[0]!.map((c) => c.id));
    expect(obs.seats.map((s) => s.remainingCount)).toEqual([2, 2, 1, 1]);
    // 观察对象结构中没有任何其他座位的手牌字段
    expect(JSON.stringify(obs)).not.toContain("hands");
  });

  it("形势判断：对家/下家/上家座位与剩牌、头游归属、阶段", () => {
    const e = makeEngine([C(3), C(4)], { hands: { 1: [C(5)], 2: [C(6), C(7)], 3: [C(8), C(9), C(10)] } });
    const sit = evaluateSituation(observeForBot(e.getContext(), 0));
    expect(sit.partnerSeat).toBe(2);
    expect(sit.nextSeat).toBe(1);
    expect(sit.prevSeat).toBe(3);
    expect(sit.partnerRemaining).toBe(2);
    expect(sit.nextRemaining).toBe(1);
    expect(sit.prevRemaining).toBe(3);
    expect(sit.opponentMinRemaining).toBe(1);
    expect(sit.phase).toBe("ENDGAME");
    expect(sit.isFreeLead).toBe(true);
  });

  it("防作弊：替换对手手牌内容（剩牌数不变）→ 决策完全相同", () => {
    const hand = [C(3), C(8), C(8, 1), C(9), C(14)];
    const a = makeEngine([...hand], { difficulty: "MASTER", hands: { 1: [C(5), C(5, 1), C(5, 2)] } });
    const b = makeEngine([...hand], { difficulty: "MASTER", hands: { 1: [C(14), C(15), C(16)] } });
    const da = decisionFor(a);
    const db = decisionFor(b);
    expect(da).toEqual(db);
  });
});

describe("上下家剩牌决策表（DECISIONS I89）", () => {
  it("下家报单（剩 1 张）：领牌不出单张，改出对子", () => {
    // hand 可拆成 对 8 + 单 5；下家剩 1 张 → 应领对子 8
    const hand = [C(5), C(8), C(8, 1)];
    const e = makeEngine([...hand], { difficulty: "MEDIUM", hands: { 1: [C(4)] } });
    const d = decisionFor(e);
    const cards = playedCards(d, hand);
    expect(d.isPass).toBe(false);
    expect(evaluateHand(cards, 5).type).toBe("PAIR");
  });

  it("上家报单（剩 1 张）：领牌同样规避单张", () => {
    const hand = [C(5), C(8), C(8, 1)];
    const e = makeEngine([...hand], { difficulty: "MEDIUM", hands: { 3: [C(4)] } });
    const d = decisionFor(e);
    expect(evaluateHand(playedCards(d, hand), 5).type).toBe("PAIR");
  });

  it("下家报双（剩 2 张）：领牌规避对子，改出单张", () => {
    const hand = [C(3), C(3, 1), C(7), C(10), C(14)];
    const e = makeEngine([...hand], { difficulty: "MEDIUM", hands: { 1: [C(4), C(5)] } });
    const d = decisionFor(e);
    expect(evaluateHand(playedCards(d, hand), 5).type).toBe("SINGLE");
  });

  it("下家剩 3 张：领牌规避三张，改出单张", () => {
    const hand = [C(4), C(4, 1), C(4, 2), C(9), C(10), C(14)];
    const e = makeEngine([...hand], { difficulty: "MEDIUM", hands: { 1: [C(4), C(5), C(6)] } });
    const d = decisionFor(e);
    expect(evaluateHand(playedCards(d, hand), 5).type).toBe("SINGLE");
  });

  it("下家报单且手里只有单张：被迫出最大的单张（最难被接走）", () => {
    const hand = [C(3), C(7), C(14)];
    const e = makeEngine([...hand], { difficulty: "MEDIUM", hands: { 1: [C(4)] } });
    const d = decisionFor(e);
    const cards = playedCards(d, hand);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.rank).toBe(14);
  });

  it("下家报双（剩 2 张）：领牌有对子与单张时优先单张；若只能出对子则出小的", () => {
    // hand 只有两对：4 和 K；被迫出对子时选小的（保留大对）
    const hand = [C(4), C(4, 1), C(13), C(13, 1)];
    const e = makeEngine([...hand], { difficulty: "MEDIUM", hands: { 1: [C(5), C(6)] } });
    const d = decisionFor(e);
    const cards = playedCards(d, hand);
    expect(evaluateHand(cards, 5).type).toBe("PAIR");
    expect(cards[0]!.rank).toBe(4);
  });

  it("上家报单且是当前最大：跟牌必须压住（大牌），不能过牌", () => {
    const hand = [C(16), C(3)];
    const e = makeEngine([...hand], { difficulty: "MEDIUM" });
    setupFollow(e, 3, [C(10)], [C(4)]); // 上家剩 1 张，出了单 10
    const d = decisionFor(e);
    expect(d.isPass).toBe(false);
    expect(playedCards(d, hand)[0]!.rank).toBe(16);
  });

  it("下家报单：跟牌用最大单张卡死，不给其接牌机会", () => {
    const hand = [C(14), C(9), C(16)];
    const e = makeEngine([...hand], { difficulty: "MEDIUM" });
    setupFollow(e, 3, [C(10)]); // 对手（上家）出的单 10
    // 让下家剩 1 张
    (e.getContext() as unknown as { hands: Record<number, Card[]> }).hands[1] = [C(4)];
    const d = decisionFor(e);
    expect(d.isPass).toBe(false);
    expect(playedCards(d, hand)[0]!.rank).toBe(16);
  });
});

describe("与对家配合（DECISIONS I89）", () => {
  it("对家报单（剩 1 张）：领牌送单张最小牌", () => {
    const hand = [C(3), C(9), C(9, 1), C(12), C(12, 1), C(14)];
    const e = makeEngine([...hand], { difficulty: "MEDIUM", hands: { 2: [C(7)], 1: [C(5), C(6), C(7), C(8), C(9)], 3: [C(5), C(6), C(7), C(8), C(9)] } });
    const d = decisionFor(e);
    const cards = playedCards(d, hand);
    expect(evaluateHand(cards, 5).type).toBe("SINGLE");
    expect(cards[0]!.rank).toBe(3);
  });

  it("对家剩 2 张：领牌送对子（最小对子）", () => {
    const hand = [C(4), C(4, 1), C(9)];
    const e = makeEngine([...hand], { difficulty: "MEDIUM", hands: { 2: [C(7), C(8)], 1: [C(5), C(6), C(7), C(8), C(9)], 3: [C(5), C(6), C(7), C(8), C(9)] } });
    const d = decisionFor(e);
    expect(evaluateHand(playedCards(d, hand), 5).type).toBe("PAIR");
  });

  it("对家剩牌少于对手时才送牌；对家比对手多时不送（避免把牌权送给对手）", () => {
    // 对家剩 3 张，但对手只剩 2 张 → 不送对子，优先卡对手
    const hand = [C(4), C(4, 1), C(9), C(10), C(14)];
    const e = makeEngine([...hand], { difficulty: "MEDIUM", hands: { 2: [C(7), C(8), C(10)], 1: [C(5), C(6)] } });
    const d = decisionFor(e);
    // 对手剩 2 张 → 领牌规避对子 → 出单张
    expect(evaluateHand(playedCards(d, hand), 5).type).toBe("SINGLE");
  });
});

describe("炸弹经济与残酷局面（DECISIONS I89）", () => {
  it("对手剩牌多、自己炸完不能收尾时，不炸对手的单张", () => {
    const hand = [C(9), C(9, 1), C(9, 2), C(9, 3), C(3), C(4)];
    const e = makeEngine([...hand], { difficulty: "MEDIUM", hands: { 1: [C(5), C(6), C(7), C(8), C(9), C(10)], 3: [C(5), C(6), C(7), C(8), C(9), C(10)] } });
    setupFollow(e, 3, [C(14)]); // 对手出 A，只能炸弹
    const d = decisionFor(e);
    expect(d.isPass).toBe(true);
  });

  it("炸完只剩一手牌时允许炸（收尾）", () => {
    const hand = [C(9), C(9, 1), C(9, 2), C(9, 3), C(3)];
    const e = makeEngine([...hand], { difficulty: "MEDIUM", hands: { 1: [C(5), C(6), C(7), C(8), C(9), C(10)], 3: [C(5), C(6), C(7), C(8), C(9), C(10)] } });
    setupFollow(e, 3, [C(14)]);
    const d = decisionFor(e);
    expect(d.isPass).toBe(false);
    expect(evaluateHand(playedCards(d, hand), 5).type).toBe("BOMB_4");
  });
});

describe("MASTER 记牌器（DECISIONS I89）", () => {
  it("下家报双时，MASTER 知道对 2（大王对）绝对最大，可安全领出", () => {
    // 大王对（weight 17）是未见牌中最大的对子；下家剩 2 张 → 领对子不会被接走
    const hand = [C(16), C(16), C(4), C(4, 1), C(9), C(9, 1)];
    const master = makeEngine([...hand], { difficulty: "MASTER", hands: { 1: [C(5), C(6)], 2: [C(7), C(8), C(9)], 3: [C(5), C(6), C(7)] } });
    const d = decisionFor(master);
    const cards = playedCards(d, hand);
    expect(evaluateHand(cards, 5).type).toBe("PAIR");
    expect(cards[0]!.rank).toBe(16);
  });

  it("下家报双时，MEDIUM 无记牌器，只能保守出最小对子 / 另作规避", () => {
    const hand = [C(16), C(16), C(4), C(4, 1), C(9), C(9, 1)];
    const medium = makeEngine([...hand], { difficulty: "MEDIUM", hands: { 1: [C(5), C(6)], 2: [C(7), C(8), C(9)], 3: [C(5), C(6), C(7)] } });
    const d = decisionFor(medium);
    // MEDIUM 规避对子：被规避时选较小的对子
    const cards = playedCards(d, hand);
    expect(cards[0]!.rank).toBe(4);
  });

  it("局面观察：更准确判断阶段（残局）与对手最小剩牌", () => {
    const hand = [C(3), C(4)];
    const e = makeEngine([...hand], { difficulty: "MASTER", hands: { 1: [C(5), C(6), C(7)], 2: [C(8)], 3: [C(9)] } });
    const obs = observeForBot(e.getContext(), 0);
    const sit = evaluateSituation(obs);
    expect(sit.phase).toBe("ENDGAME");
    expect(sit.opponentMinRemaining).toBe(1);
    expect(sit.partnerRemaining).toBe(1);
    // 直接调用纯函数入口（仅依赖 observation）的结果与 decidePlay 一致
    const direct = decidePlayFromObservation(obs, () => 0.1);
    const viaCtx = decidePlay(0, { ctx: e.getContext(), rng: () => 0.1 });
    expect(direct).toEqual(viaCtx);
  });
});
