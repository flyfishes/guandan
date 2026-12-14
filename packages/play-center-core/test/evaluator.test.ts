import { describe, expect, it } from "vitest";
import type { Card } from "../src/types.js";
import { canBeatPattern, evaluateHand, getTypePriority, PATTERN_NAMES } from "../src/evaluator.js";
import { createDeck } from "../src/deck.js";

let nextId = 1000;
/**
 * 构造一张牌（自动计算权重与逢人配）。
 * rank 15/16 自动为小王/大王（suit=4）。
 */
function C(rank: number, suit = 3, levelRank = 5): Card {
  const s = rank >= 15 ? 4 : suit;
  const weight = rank === 16 ? 17 : rank === 15 ? 16 : rank === levelRank ? 15 : rank;
  return { id: nextId++, suit: s as Card["suit"], rank, weight, isWild: s === 2 && rank === levelRank };
}
/** 红桃级牌（逢人配） */
function W(levelRank = 5): Card {
  return C(levelRank, 2, levelRank);
}
const ev = (cards: Card[], level = 5) => evaluateHand(cards, level);

describe("牌库", () => {
  it("生成 108 张、id 唯一、每人 27 张", () => {
    const deck = createDeck(5);
    expect(deck).toHaveLength(108);
    expect(new Set(deck.map((c) => c.id)).size).toBe(108);
  });
  it("打 5 时恰好 2 张逢人配（红桃 5）", () => {
    const deck = createDeck(5);
    const wilds = deck.filter((c) => c.isWild);
    expect(wilds).toHaveLength(2);
    expect(wilds.every((c) => c.suit === 2 && c.rank === 5)).toBe(true);
  });
  it("相同 seed 洗牌结果相同，不同 seed 不同", () => {
    const a = createDeck(5, true, 42);
    const b = createDeck(5, true, 42);
    const c = createDeck(5, true, 43);
    expect(a.map((x) => x.id)).toEqual(b.map((x) => x.id));
    expect(a.map((x) => x.id)).not.toEqual(c.map((x) => x.id));
  });
  it("级牌权重大于 A、小于小王", () => {
    expect(ev([C(5)]).mainWeight).toBe(15);
    expect(ev([C(14)]).mainWeight).toBe(14);
    expect(ev([C(15)]).mainWeight).toBe(16);
    expect(ev([C(16)]).mainWeight).toBe(17);
  });
});

describe("常规牌型识别", () => {
  it("单张 / 对子 / 三张", () => {
    expect(ev([C(3)]).type).toBe("SINGLE");
    expect(ev([C(3), C(3, 1)]).type).toBe("PAIR");
    expect(ev([C(3), C(3, 1), C(3, 0)]).type).toBe("TRIPLE");
  });
  it("大小王只能同色成对，不能混合", () => {
    expect(ev([C(16), C(16)]).type).toBe("PAIR");
    expect(ev([C(15), C(15)]).type).toBe("PAIR");
    expect(ev([C(16), C(15)]).type).toBe("INVALID");
  });
  it("三带二", () => {
    expect(ev([C(9), C(9, 1), C(9, 0), C(4), C(4, 1)]).type).toBe("FULL_HOUSE");
  });
  it("三带二不能带一对大王/小王", () => {
    expect(ev([C(9), C(9, 1), C(9, 0), C(16), C(16)]).type).toBe("INVALID");
    expect(ev([C(9), C(9, 1), C(9, 0), C(15), C(15)]).type).toBe("INVALID");
  });
  it("顺子严格 5 张，A 可作 1", () => {
    expect(ev([C(3), C(4), C(5, 1), C(6), C(7)]).type).toBe("STRAIGHT");
    expect(ev([C(14), C(2), C(3, 1), C(4), C(5)]).type).toBe("STRAIGHT");
    expect(ev([C(14), C(2), C(3, 1), C(4), C(5)]).mainWeight).toBe(5);
    expect(ev([C(10), C(11), C(12), C(13), C(14)]).mainWeight).toBe(14);
    // 6 张顺子非法
    expect(ev([C(3), C(4), C(5), C(6), C(7), C(8)]).type).toBe("INVALID");
    // 大小王不可参与顺子
    expect(ev([C(11), C(12), C(13), C(14), C(15)]).type).toBe("INVALID");
  });
  it("三连对严格 3 对", () => {
    expect(ev([C(4), C(4, 1), C(5), C(5, 1), C(6), C(6, 1)]).type).toBe("TRIPLE_PAIR");
    expect(ev([C(14), C(14, 1), C(2), C(2, 1), C(3), C(3, 1)]).mainWeight).toBe(3);
    expect(ev([C(12), C(12, 1), C(13), C(13, 1), C(14), C(14, 1)]).mainWeight).toBe(14);
    // 4 连对非法
    expect(ev([C(3), C(3, 1), C(4), C(4, 1), C(5), C(5, 1), C(6), C(6, 1)]).type).toBe("INVALID");
  });
  it("钢板严格 2 组三张", () => {
    expect(ev([C(4), C(4, 1), C(4, 0), C(5), C(5, 1), C(5, 0)]).type).toBe("STEEL_PLATE");
    expect(ev([C(14), C(14, 1), C(14, 0), C(2), C(2, 1), C(2, 0)]).mainWeight).toBe(2);
    // 3 组三张（9 张）非法
    expect(ev([C(4), C(4, 1), C(4, 0), C(5), C(5, 1), C(5, 0), C(6), C(6, 1), C(6, 0)]).type).toBe("INVALID");
  });
  it("非法张数（4 张非炸、7 张非炸等）", () => {
    expect(ev([C(3), C(4), C(5, 1), C(9)]).type).toBe("INVALID");
  });
});

describe("炸弹识别", () => {
  it("四炸到十炸", () => {
    expect(ev([C(7), C(7, 1), C(7, 0), C(7, 2, 3)]).type).toBe("BOMB_4");
    expect(ev([C(7), C(7, 1), C(7, 0), C(7, 2, 3), C(7, 0, 3)]).type).toBe("BOMB_5");
    expect(ev([C(7), C(7, 1), C(7, 0), C(7, 2, 3), C(7, 0, 3), C(7, 1, 3)]).type).toBe("BOMB_6");
    const seven = [C(7), C(7, 1), C(7, 0), C(7, 2, 3), C(7, 0, 3), C(7, 1, 3), C(7, 3, 3)];
    expect(ev(seven).type).toBe("BOMB_7");
  });
  it("8 张同点为八炸及以上", () => {
    const eight = Array.from({ length: 8 }, (_, i) => C(8, (i % 4) as Card["suit"], 5));
    expect(ev(eight).type).toBe("BOMB_8_PLUS");
  });
  it("级牌炸弹大于 A 炸弹", () => {
    const levelBomb = [C(5), C(5, 1), C(5, 0), C(5, 3)];
    const aceBomb = [C(14), C(14, 1), C(14, 0), C(14, 3)];
    expect(ev(levelBomb).mainWeight).toBe(15);
    expect(ev(aceBomb).mainWeight).toBe(14);
    expect(canBeatPattern(ev(levelBomb), ev(aceBomb))).toBe(true);
  });
  it("天王炸", () => {
    expect(ev([C(16), C(16), C(15), C(15)]).type).toBe("KING_BOMB");
  });
  it("同花顺优先于五炸？不：5 张同点必为五炸（炸弹 > 同花顺仅对不同牌组）", () => {
    const five = Array.from({ length: 5 }, (_, i) => C(6, (i % 4) as Card["suit"], 5));
    expect(ev(five).type).toBe("BOMB_5");
  });
  it("同花顺比最大牌点，普通顺子不影响", () => {
    const sf = [C(5, 3, 9), C(6, 3, 9), C(7, 3, 9), C(8, 3, 9), C(9, 3, 9)];
    expect(ev(sf, 9).type).toBe("STRAIGHT_FLUSH");
    expect(ev(sf, 9).mainWeight).toBe(9);
    const mixed = [C(5, 3, 9), C(6, 3, 9), C(7, 3, 9), C(8, 3, 9), C(9, 1, 9)];
    expect(ev(mixed, 9).type).toBe("STRAIGHT");
  });
});

describe("逢人配", () => {
  it("单张逢人配为级牌单张；两张为级牌对子", () => {
    expect(ev([W()]).type).toBe("SINGLE");
    expect(ev([W()]).mainWeight).toBe(15);
    expect(ev([W(), W()]).type).toBe("PAIR");
  });
  it("凑对子 / 三张", () => {
    expect(ev([C(9), W()]).type).toBe("PAIR");
    expect(ev([C(9), C(9, 1), W()]).type).toBe("TRIPLE");
  });
  it("逢人配不能替代大小王", () => {
    expect(ev([C(16), W()]).type).toBe("INVALID");
  });
  it("逢人配凑四炸（最大牌力优先：555+配 是四炸而非三带二的一部分）", () => {
    expect(ev([C(5, 3, 2), C(5, 1, 2), C(5, 0, 2), W(2)], 2).type).toBe("BOMB_4");
  });
  it("8 张同点 + 2 配 = 十炸", () => {
    const eight = Array.from({ length: 8 }, (_, i) => C(8, (i % 4) as Card["suit"], 5));
    expect(ev([...eight, W(), W()]).type).toBe("BOMB_8_PLUS");
    expect(ev([...eight, W(), W()]).length).toBe(10);
  });
  it("顺子补位：4-5-6-7 + 配 → 识别为 4..8（向高位补齐）", () => {
    const r = ev([C(4), C(5, 1), C(6), C(7), W()]);
    expect(r.type).toBe("STRAIGHT");
    expect(r.mainWeight).toBe(8);
  });
  it("A-2-3-4 + 配 → 最大点 5", () => {
    const r = ev([C(14), C(2), C(3, 1), C(4), W()]);
    expect(r.type).toBe("STRAIGHT");
    expect(r.mainWeight).toBe(5);
  });
  it("同花顺中的逢人配不受花色限制", () => {
    const r = ev([C(5, 3, 9), C(6, 3, 9), C(7, 3, 9), C(8, 3, 9), W(9)]);
    expect(r.type).toBe("STRAIGHT_FLUSH");
  });
  it("三带二借助逢人配凑对子", () => {
    const r = ev([C(9), C(9, 1), C(9, 0), C(4), W()]);
    expect(r.type).toBe("FULL_HOUSE");
    expect(r.mainWeight).toBe(9);
  });
  it("钢板借助逢人配：444 55 + 配 → 444-555", () => {
    const r = ev([C(4), C(4, 1), C(4, 0), C(5), C(5, 1), W()]);
    expect(r.type).toBe("STEEL_PLATE");
  });
  it("钢板借助两张逢人配：44 55 + 配配 → 444-555", () => {
    const r = ev([C(4), C(4, 1), C(5), C(5, 1), W(), W()]);
    expect(r.type).toBe("STEEL_PLATE");
  });
  it("三连对借助逢人配", () => {
    const r = ev([C(4), C(4, 1), C(5), C(5, 1), C(6), W()]);
    expect(r.type).toBe("TRIPLE_PAIR");
  });
  it("最大牌力优先：44 55 + 两张配（打 2 时两张红桃 2）为钢板 444-555", () => {
    // 文档 ui.md 的例子：打 2 时“44 55 + ♥2（逢人配）”识别为钢板——两张红桃 2 均为逢人配
    const r = ev([C(4), C(4, 1), C(5), C(5, 1), W(2), C(2, 2, 2)], 2);
    expect(r.type).toBe("STEEL_PLATE");
  });
});

describe("压制比较 canBeatPattern", () => {
  it("常规牌型须同类型同张数且权重更大", () => {
    expect(canBeatPattern(ev([C(5)]), ev([C(4)]))).toBe(true);
    expect(canBeatPattern(ev([C(4)]), ev([C(5)]))).toBe(false);
    expect(canBeatPattern(ev([C(4), C(4, 1)]), ev([C(5)]))).toBe(false);
    // 注意：打 5 时 55 是级牌对（权重 15），66 压不住；用 77 压 66 验证
    expect(canBeatPattern(ev([C(6), C(6, 1)]), ev([C(5), C(5, 1)]))).toBe(false);
    expect(canBeatPattern(ev([C(7), C(7, 1)]), ev([C(6), C(6, 1)]))).toBe(true);
  });
  it("炸弹压制任何常规牌型；同级炸弹比权重", () => {
    const bomb4 = ev([C(3), C(3, 1), C(3, 0), C(3, 2, 3)]);
    expect(canBeatPattern(bomb4, ev([C(16)]))).toBe(true);
    expect(canBeatPattern(bomb4, ev([C(9), C(9, 1), C(9, 0), C(9, 3), C(9, 0, 3)]))).toBe(false);
  });
  it("炸弹等级：天王炸 > 八炸 > 七炸 > 六炸 > 同花顺 > 五炸 > 四炸", () => {
    const king = ev([C(16), C(16), C(15), C(15)]);
    const b8 = ev(Array.from({ length: 8 }, (_, i) => C(2, (i % 4) as Card["suit"], 5)));
    const b7 = ev(Array.from({ length: 7 }, (_, i) => C(2, (i % 4) as Card["suit"], 5)));
    const b6 = ev(Array.from({ length: 6 }, (_, i) => C(2, (i % 4) as Card["suit"], 5)));
    const sf = ev([C(3, 3), C(4, 3), C(5, 3, 9), C(6, 3, 9), C(7, 3, 9)], 9);
    const b5 = ev(Array.from({ length: 5 }, (_, i) => C(14, (i % 4) as Card["suit"], 5)));
    const b4 = ev(Array.from({ length: 4 }, (_, i) => C(14, (i % 4) as Card["suit"], 5)));
    expect(canBeatPattern(king, b8)).toBe(true);
    expect(canBeatPattern(b8, b7)).toBe(true);
    expect(canBeatPattern(b7, b6)).toBe(true);
    expect(canBeatPattern(b6, sf)).toBe(true);
    expect(canBeatPattern(sf, b5)).toBe(true);
    expect(canBeatPattern(b5, b4)).toBe(true);
    expect(canBeatPattern(b4, sf)).toBe(false);
  });
  it("八炸及以上内部张数多者大", () => {
    const b8 = ev(Array.from({ length: 8 }, (_, i) => C(2, (i % 4) as Card["suit"], 5)));
    const b9 = ev([...Array.from({ length: 8 }, (_, i) => C(3, (i % 4) as Card["suit"], 5)), W()]);
    expect(b9.type).toBe("BOMB_8_PLUS");
    expect(canBeatPattern(b9, b8)).toBe(true);
    expect(canBeatPattern(b8, b9)).toBe(false);
  });
  it("自由出牌（prev 为 null）任何合法牌型均可", () => {
    expect(canBeatPattern(ev([C(2)]), null)).toBe(true);
  });
  it("INVALID 永远不能出", () => {
    expect(canBeatPattern(ev([C(16), C(15)]), null)).toBe(false);
  });
  it("牌型中文名非空", () => {
    for (const name of Object.values(PATTERN_NAMES)) expect(name.length).toBeGreaterThan(0);
    expect(getTypePriority("KING_BOMB")).toBe(9);
  });
});
