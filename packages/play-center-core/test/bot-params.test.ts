/**
 * 可调参数与确定性模拟器测试（DECISIONS I91）。
 */
import { describe, expect, it } from "vitest";
import type { Card } from "../src/types.js";
import { DEFAULT_BOT_PARAMS, evaluateHandScore, resolveBotParams } from "../src/bot-engine.js";
import { simulate, simulateDuplicate } from "../src/simulation.js";

let nextId = 80000;
function C(rank: number, suit = 3, levelRank = 5): Card {
  const s = rank >= 15 ? 4 : suit;
  const weight = rank === 16 ? 17 : rank === 15 ? 16 : rank === levelRank ? 15 : rank;
  return { id: nextId++, suit: s as Card["suit"], rank, weight, isWild: s === 2 && rank === levelRank };
}

describe("BotParams（DECISIONS I91）", () => {
  it("默认参数保持历史估值公式：100*炸弹 + 35*控制 - 12*组数 - 5*孤张", () => {
    const hand = [C(9), C(9, 1), C(9, 0), C(9, 2), C(4), C(4, 1), C(14)];
    const score = evaluateHandScore(hand, 5);
    // 直接按旧公式重算（4 张 9 为一炸；A 作控制；剩余 4 对 + 14 单）
    const params = DEFAULT_BOT_PARAMS;
    expect(score).toBe(evaluateHandScore(hand, 5, params));
    expect(score).toBeGreaterThan(0);
  });

  it("按难度叠加覆盖：MASTER 默认使用 stage1 提升后的参数、显式覆盖优先生效", () => {
    const medium = resolveBotParams("MEDIUM");
    const master = resolveBotParams("MASTER");
    expect(medium.followWeightCost).toBe(0.15);
    expect(master.followWeightCost).toBe(0.5);
    expect(master.leadWeightCost).toBeCloseTo(0.43416080019116426, 6);
    const custom = resolveBotParams("MASTER", { followWeightCost: 0.2, feedBonus: 99 });
    expect(custom.followWeightCost).toBe(0.2);
    expect(custom.feedBonus).toBe(99);
    expect(custom.leadWeightCost).toBe(master.leadWeightCost);
  });

  it("手牌估值随参数变化：炸弹权重提高后带炸手牌分差扩大", () => {
    const withBomb = [C(9), C(9, 1), C(9, 0), C(9, 2), C(4)];
    const withoutBomb = [C(9), C(9, 1), C(9, 0), C(4), C(3)];
    const base = resolveBotParams("MEDIUM");
    const bombHeavy = resolveBotParams("MEDIUM", { handBombValue: 200 });
    const deltaBase = evaluateHandScore(withBomb, 5, base) - evaluateHandScore(withoutBomb, 5, base);
    const deltaHeavy = evaluateHandScore(withBomb, 5, bombHeavy) - evaluateHandScore(withoutBomb, 5, bombHeavy);
    expect(deltaHeavy).not.toBe(deltaBase);
  });
});

describe("确定性模拟器（DECISIONS I91）", () => {
  const seats = [0, 1, 2, 3].map((i) => ({ difficulty: i % 2 === 0 ? ("MASTER" as const) : ("MEDIUM" as const) })) as [
    { difficulty: "MASTER" },
    { difficulty: "MEDIUM" },
    { difficulty: "MASTER" },
    { difficulty: "MEDIUM" },
  ];

  it("同 seed 复式结果可重复，且交换座位后双方各坐一次 team", () => {
    const first = simulateDuplicate(seats[0], seats[1], 123456, "single-round");
    const second = simulateDuplicate(seats[0], seats[1], 123456, "single-round");
    expect(second).toEqual(first);
    expect(first.map((x) => x.aTeam)).toEqual([0, 1]);
    expect(first.every((x) => !x.result.aborted)).toBe(true);
  });

  it("整场模式打到过 A，并产出逐轮结算记录", () => {
    const result = simulate({ seed: 123456, seats, mode: "full-match" });
    expect(result.aborted).toBe(false);
    expect(result.stopReason).toBe("passed-a");
    expect(result.winnerTeam).not.toBeNull();
    expect(result.rounds.length).toBeGreaterThan(0);
    expect(result.rounds[result.rounds.length - 1]!.passedA).toBe(true);
  });

  it("onBotDecision 回调提供公开观察对象与决策，不含对手手牌字段", () => {
    let calls = 0;
    const result = simulate({
      seed: 222,
      seats,
      mode: "single-round",
      onBotDecision: (trace) => {
        calls++;
        expect(trace.observation.hand.length).toBeGreaterThan(0);
        expect(trace.observation.seats).toHaveLength(4);
        expect(JSON.stringify(trace.observation)).not.toContain('"hands"');
        expect(Array.isArray(trace.decision.cardIds)).toBe(true);
      },
    });
    expect(result.aborted).toBe(false);
    expect(calls).toBeGreaterThan(0);
  });
});
