import { describe, expect, it } from "vitest";
import type { CardDto, GameEventDto, ViewSnapshot } from "@guandan/protocol";
import { applyEventBatch, viewFromSnapshot, type TableView } from "../src/table/view-reducer.js";
import { buildGroupedColumns, createGroup, flattenColumns, previewPattern, smartRangeSelect, sortHandDefault, toggleColumn, toggleSelected } from "../src/table/hand-utils.js";
import { canBeatPattern, evaluateHand, type Card } from "@guandan/play-center-core";

let id = 0;
const C = (rank: number, suit = 3, level = 5): CardDto => {
  const s = rank >= 15 ? 4 : suit;
  const weight = rank === 16 ? 17 : rank === 15 ? 16 : rank === level ? 15 : rank;
  return { id: id++, suit: s as CardDto["suit"], rank, weight, isWild: s === 2 && rank === level };
};

function snapshot(over: Partial<ViewSnapshot> & { myHand?: CardDto[] } = {}): ViewSnapshot {
  return {
    epoch: 1,
    lastSeqNo: 10,
    viewerSeat: 0,
    matchInfo: { matchId: "m", roomId: "r", roomKind: "FRIEND", epoch: 1, roundNo: 1, teamLevels: [2, 2], attackTeam: null, failACount: [0, 0], levelRank: 2, matchState: "MATCH_ACTIVE", matchWinnerTeam: null },
    roundState: { roundState: "R_PLAYING", finishedOrder: [], settlement: null, tribute: { mode: "NONE", pendingGivers: [], pendingReceivers: [], eligibleTributeIds: [], eligibleReturnIds: [], isReturnFallback: false, targets: {} } },
    myHand: over.myHand ?? [C(3), C(4), C(5, 1)],
    players: [0, 1, 2, 3].map((s) => ({ seatNo: s, userId: `u${s}`, nickname: `P${s}`, team: (s % 2) as 0 | 1, isBot: s !== 0, isHostage: false, isOnline: true, remainingCount: 27, finishedRank: null })),
    table: { currentTurnSeat: 0, turnSeq: 1, turnDeadlineMs: null, turnRemainingMs: null, lastTrickWinnerSeat: null, lastTrickPattern: null, lastPlayed: null, passedSeats: [] },
    ruleConfig: { passAFailLimit: 3, turnTimeoutMs: 30000, tributeTimeoutMs: 15000 },
    ...over,
  };
}

const ev = (seqNo: number, kind: GameEventDto["kind"], seatNo?: number, payload?: unknown): GameEventDto => ({ seqNo, timestampMs: 0, kind, seatNo, payload });

describe("view-reducer：(epoch, seqNo) 应用规则", () => {
  it("快照建立基线", () => {
    const v = viewFromSnapshot(snapshot());
    expect(v.epoch).toBe(1);
    expect(v.appliedSeqNo).toBe(10);
  });

  it("同纪元连续增量被应用，seqNo 前进", () => {
    const v = viewFromSnapshot(snapshot());
    const r = applyEventBatch(v, [ev(11, "PLAYED", 1, { cards: [C(9)], pattern: { type: "SINGLE", mainWeight: 9, length: 1 }, remainingCount: 26 }), ev(12, "TURN_CHANGED", 2, { turnSeq: 2 })], 1);
    expect(r.kind).toBe("applied");
    if (r.kind !== "applied") throw new Error("expected applied");
    expect(r.view.appliedSeqNo).toBe(12);
    expect(r.view.snapshot.players[1]!.remainingCount).toBe(26);
    expect(r.view.snapshot.table.currentTurnSeat).toBe(2);
    expect(r.view.snapshot.table.lastPlayed?.seatNo).toBe(1);
  });

  it("重复/乱序（seqNo <= 已应用）被丢弃", () => {
    const v = viewFromSnapshot(snapshot());
    const r = applyEventBatch(v, [ev(10, "PASSED", 1), ev(9, "PASSED", 2)], 1);
    if (r.kind !== "applied") throw new Error("expected applied");
    expect(r.view.appliedSeqNo).toBe(10);
    expect(r.view.snapshot.table.passedSeats).toEqual([]);
  });

  it("跳号返回 gap（fromSeq, toSeq）", () => {
    const v = viewFromSnapshot(snapshot());
    const r = applyEventBatch(v, [ev(13, "PASSED", 1)], 1);
    expect(r).toEqual({ kind: "gap", fromSeq: 11, toSeq: 12 });
  });

  it("旧纪元消息被丢弃（stale）", () => {
    const v = viewFromSnapshot(snapshot());
    expect(applyEventBatch(v, [ev(11, "PASSED", 1)], 0)).toEqual({ kind: "stale" });
  });

  it("新纪元消息要求快照（need-snapshot）", () => {
    const v = viewFromSnapshot(snapshot());
    expect(applyEventBatch(v, [ev(1, "PASSED", 1)], 2)).toEqual({ kind: "need-snapshot" });
  });

  it("自己出牌后手牌移除对应牌", () => {
    const hand = [C(3), C(4), C(5, 1)];
    const v = viewFromSnapshot(snapshot({ myHand: hand }));
    const r = applyEventBatch(v, [ev(11, "PLAYED", 0, { cards: [hand[1]], pattern: { type: "SINGLE", mainWeight: 4, length: 1 }, remainingCount: 2 })], 1);
    expect(r.kind === "applied" && r.view.snapshot.myHand.map((c) => c.id)).toEqual([hand[0]!.id, hand[2]!.id]);
  });

  it("出完牌的玩家获得名次；结算事件设置 settlement", () => {
    const v = viewFromSnapshot(snapshot());
    const r1 = applyEventBatch(v, [ev(11, "PLAYED", 1, { cards: [C(9)], pattern: { type: "SINGLE", mainWeight: 9, length: 1 }, remainingCount: 0, isFinished: true })], 1);
    if (r1.kind !== "applied") throw new Error("expected applied");
    expect(r1.view.snapshot.players[1]!.finishedRank).toBe(1);
    const settlement = { roundNo: 1, levelRank: 2, finishedOrder: [1, 3, 0, 2], winTeam: 1, resultType: "DOUBLE_DOWN", levelGain: 3, passedA: false, matchWinnerTeam: null, nextTeamLevels: [2, 5], nextAttackTeam: 1, failACountAfter: [0, 0] };
    const r2 = applyEventBatch(r1.view, [ev(12, "ROUND_SETTLED", undefined, settlement)], 1);
    if (r2.kind !== "applied") throw new Error("expected applied");
    expect(r2.view.snapshot.roundState.roundState).toBe("R_ROUND_OVER");
  });

  it("托管变更更新玩家状态", () => {
    const v = viewFromSnapshot(snapshot());
    const r = applyEventBatch(v, [ev(11, "HOSTAGE_CHANGED", 2, { enable: true })], 1);
    expect(r.kind === "applied" && r.view.snapshot.players[2]!.isHostage).toBe(true);
  });

  it("MATCH_ENDED 更新比赛状态", () => {
    const v = viewFromSnapshot(snapshot());
    const r = applyEventBatch(v, [ev(11, "MATCH_ENDED", undefined, { winnerTeam: 0 })], 1);
    if (r.kind !== "applied") throw new Error("expected applied");
    expect(r.view.snapshot.matchInfo.matchState).toBe("MATCH_ENDED");
    expect(r.view.snapshot.matchInfo.matchWinnerTeam).toBe(0);
  });
});

describe("进贡/还贡事件自足（DECISIONS I50）", () => {
  const cards: CardDto[] = Array.from({ length: 27 }, (_, i) => C(5 + (i % 6)));
  const base = snapshot({ myHand: cards });
  base.matchInfo.roundNo = 2;
  base.roundState.roundState = "R_TRIBUTE_WAIT";
  base.roundState.tribute = { mode: "DOUBLE", pendingGivers: [0, 2], pendingReceivers: [], eligibleTributeIds: [cards[0]!.id], eligibleReturnIds: [], isReturnFallback: false, targets: {} };
  base.table.turnSeq = 80;
  base.table.turnRemainingMs = 30_000;

  it("我进贡后：手牌移除该牌，待进贡列表清空", () => {
    let v = viewFromSnapshot(base);
    const r = applyEventBatch(v, [ev(11, "TRIBUTE_SUBMITTED", 0, { cardId: cards[0]!.id, card: cards[0] }), ev(12, "TURN_CHANGED", 2, { turnSeq: 81, remainingMs: 30_000, phase: "R_TRIBUTE_WAIT" })], 1);
    if (r.kind !== "applied") throw new Error("expected applied");
    v = r.view;
    expect(v.snapshot.myHand).toHaveLength(26);
    expect(v.snapshot.myHand.some((c) => c.id === cards[0]!.id)).toBe(false);
    expect(v.snapshot.roundState.tribute.eligibleTributeIds).toEqual([]);
    expect(v.snapshot.roundState.tribute.pendingGivers).toEqual([2]);
  });

  it("我收到还贡后：手牌加入这张牌，不必等待快照", () => {
    let v = viewFromSnapshot(base);
    const given = cards[0]!;
    const returned: CardDto = { id: 9_001, suit: 2, rank: 7, weight: 7, isWild: false };
    const r1 = applyEventBatch(v, [ev(11, "TRIBUTE_SUBMITTED", 0, { cardId: given.id, card: given })], 1);
    if (r1.kind !== "applied") throw new Error("expected applied");
    v = r1.view;
    const r2 = applyEventBatch(v, [ev(12, "RETURN_SUBMITTED", 3, { cardId: returned.id, card: returned, toSeat: 0 }), ev(13, "TURN_CHANGED", 1, { turnSeq: 83, remainingMs: 30_000, phase: "R_RETURN_TRIBUTE_WAIT" })], 1);
    if (r2.kind !== "applied") throw new Error("expected applied");
    v = r2.view;
    expect(v.snapshot.myHand).toHaveLength(27);
    expect(v.snapshot.myHand.some((c) => c.id === returned.id)).toBe(true);
    expect(v.snapshot.roundState.tribute.pendingReceivers).not.toContain(3);
  });

  it("我还贡后：手牌移除该牌，可选还贡列表清空", () => {
    const b = { ...base, myHand: [...cards] };
    b.roundState.roundState = "R_RETURN_TRIBUTE_WAIT";
    b.roundState.tribute = { mode: "SINGLE", pendingGivers: [], pendingReceivers: [0], eligibleTributeIds: [], eligibleReturnIds: [cards[3]!.id], isReturnFallback: false, targets: { 3: 0 } };
    let v = viewFromSnapshot(b);
    const r = applyEventBatch(v, [ev(11, "RETURN_SUBMITTED", 0, { cardId: cards[3]!.id, card: cards[3], toSeat: 3 })], 1);
    if (r.kind !== "applied") throw new Error("expected applied");
    v = r.view;
    expect(v.snapshot.myHand).toHaveLength(26);
    expect(v.snapshot.myHand.some((c) => c.id === cards[3]!.id)).toBe(false);
    expect(v.snapshot.roundState.tribute.eligibleReturnIds).toEqual([]);
  });

  it("全部还贡完成后进入行牌阶段，不再停留在还贡提示", () => {
    let v = viewFromSnapshot(base);
    const given = cards[0]!;
    const r1 = applyEventBatch(v, [ev(11, "TRIBUTE_SUBMITTED", 0, { cardId: given.id, card: given })], 1);
    if (r1.kind !== "applied") throw new Error("expected applied");
    v = r1.view;
    const returned: CardDto = { id: 9_001, suit: 2, rank: 7, weight: 7, isWild: false };
    const r2 = applyEventBatch(v, [ev(12, "RETURN_SUBMITTED", 3, { cardId: returned.id, card: returned, toSeat: 0 }), ev(13, "TURN_CHANGED", 1, { turnSeq: 83, remainingMs: 30_000, phase: "R_RETURN_TRIBUTE_WAIT" })], 1);
    if (r2.kind !== "applied") throw new Error("expected applied");
    v = r2.view;
    const r3 = applyEventBatch(v, [ev(14, "RETURN_SUBMITTED", 1, { cardId: 9_002, card: { id: 9_002, suit: 0, rank: 9, weight: 9, isWild: false }, toSeat: 2 }), ev(15, "TURN_CHANGED", 3, { turnSeq: 84, remainingMs: 30_000, phase: "R_PLAYING" })], 1);
    if (r3.kind !== "applied") throw new Error("expected applied");
    expect(r3.view.snapshot.roundState.roundState).toBe("R_PLAYING");
    expect(r3.view.snapshot.roundState.tribute.pendingReceivers).toEqual([]);
  });
});

describe("hand-utils 理牌", () => {
  it("炸弹与同花顺置左并带标签；逢人配独立成列", () => {
    // 打 2：红桃 2 是逢人配
    const hand = [C(3), C(3, 1), C(3, 0), C(3, 2, 9), C(10, 3), C(11, 3), C(12, 3), C(13, 3), C(14, 3), C(2, 2, 2), C(9), C(9, 1)];
    const cols = sortHandDefault(hand, 2);
    const labels = cols.map((c) => c.label);
    expect(labels).toContain("四炸");
    expect(labels).toContain("同花顺");
    expect(labels).toContain("逢人配");
    // 炸弹与同花顺在逢人配之前，逢人配在常规列之前
    expect(labels.indexOf("四炸")).toBeLessThan(labels.indexOf("逢人配"));
    expect(labels.indexOf("同花顺")).toBeLessThan(labels.indexOf("逢人配"));
    expect(labels.indexOf("逢人配")).toBeLessThan(labels.indexOf(null));
    // 覆盖全部手牌
    expect(flattenColumns(cols).map((c) => c.id).sort()).toEqual(hand.map((c) => c.id).sort());
  });

  it("同花顺在打 5 时可借逢人配（红桃 5）补位", () => {
    const hand = [C(6, 3), C(7, 3), C(8, 3), C(9, 3), C(5, 2)];
    const cols = sortHandDefault(hand, 5);
    expect(cols.some((c) => c.label === "同花顺" && c.cards.length === 5)).toBe(true);
  });

  it("常规牌按权重降序归列，同权重同列", () => {
    // 打 2：级牌 2 权重最高（15），A 次之
    const hand = [C(3), C(3, 1), C(14), C(14, 1), C(10, 3), C(10, 0)];
    const cols = sortHandDefault(hand, 2);
    const regular = cols.filter((c) => c.label === null);
    expect(regular.map((c) => c.cards[0]!.weight)).toEqual([14, 10, 3]);
    expect(regular[0]!.cards).toHaveLength(2);
    expect(regular[1]!.cards).toHaveLength(2);
  });

  it("预览牌型与 Host 评估一致：555+配 → 四炸", () => {
    const sel = [C(5, 3, 2), C(5, 1, 2), C(5, 0, 2), C(2, 2, 2)];
    expect(previewPattern(sel, 2)!.type).toBe("BOMB_4");
  });

  it("toggleSelected / toggleColumn", () => {
    expect(toggleSelected([1, 2], 3)).toEqual([1, 2, 3]);
    expect(toggleSelected([1, 2], 1)).toEqual([2]);
    const col = [C(4), C(4, 1)];
    expect(toggleColumn([], col)).toEqual(col.map((c) => c.id));
    expect(toggleColumn(col.map((c) => c.id), col)).toEqual([]);
  });

  it("smartRangeSelect：5 列可成顺子时每列只取 1 张", () => {
    // 打 5：顺子用 8-Q（不含级牌 5，列保持相邻）
    const hand = [C(8), C(8, 1), C(9, 1), C(10, 0), C(11, 1), C(12, 0), C(13)];
    const cols = sortHandDefault(hand, 5);
    // 列按权重降序：13,12,11,10,9,8|8；取 8..12 五列
    const end = cols.findIndex((c) => c.cards[0]!.rank === 8);
    const picked = smartRangeSelect([], cols, end - 4, end, 5);
    const cards = hand.filter((c) => picked.includes(c.id));
    expect(cards).toHaveLength(5);
    expect(cards.map((c) => c.rank).sort((a, b) => a - b)).toEqual([8, 9, 10, 11, 12]);
  });

  it("smartRangeSelect：不成顺时整列全选", () => {
    const hand = [C(3), C(3, 1), C(9), C(13)];
    const cols = sortHandDefault(hand, 5);
    const picked = smartRangeSelect([], cols, 0, cols.length - 1, 5);
    expect(picked).toHaveLength(4);
  });

  it("从自动识别的四炸里抽走 1 张与其他牌组队：剩余 3 张不再标为四炸（DECISIONS I90）", () => {
    const hand = [C(9), C(9, 1), C(9, 0), C(9, 3), C(3), C(4), C(10)];
    const nines = hand.filter((c) => c.rank === 9);
    // 默认理牌识别为四炸
    expect(sortHandDefault(hand, 5).some((c) => c.label === "四炸")).toBe(true);
    // 抽走 1 张 9 与 1 张 3 组成手动组合
    const created = createGroup([], [nines[0]!.id, hand[4]!.id], 1, "组合1");
    if (!created) throw new Error("expected group");
    const cols = buildGroupedColumns(hand, 5, created.groups);
    // 手动组合在最左
    expect(cols[0]!.label).toBe("组合1");
    expect(cols[0]!.cards.map((c) => c.id).sort()).toEqual([nines[0]!.id, hand[4]!.id].sort());
    // 剩余 3 张 9：不再有“四炸”标签，同权重归为一列（3 张）
    expect(cols.some((c) => c.label === "四炸")).toBe(false);
    const restNines = cols.find((c) => c.label === null && c.cards.some((x) => x.rank === 9))!;
    expect(restNines.label).toBeNull();
    expect(restNines.cards.filter((c) => c.rank === 9)).toHaveLength(3);
    // 所有牌不重不漏
    expect(flattenColumns(cols).map((c) => c.id).sort()).toEqual(hand.map((c) => c.id).sort());
  });

  it("从自动识别的同花顺里抽走 1 张与其他牌组队：剩余牌不再标为同花顺（DECISIONS I90）", () => {
    const hand = [C(6, 3), C(7, 3), C(8, 3), C(9, 3), C(10, 3), C(3), C(14)];
    expect(sortHandDefault(hand, 5).some((c) => c.label === "同花顺")).toBe(true);
    const created = createGroup([], [hand[0]!.id, hand[5]!.id], 1, "组合1");
    if (!created) throw new Error("expected group");
    const cols = buildGroupedColumns(hand, 5, created.groups);
    expect(cols.some((c) => c.label === "同花顺")).toBe(false);
    // 剩余 7/8/9/10 不同权重，各自成列（不是原来的一整列）
    const ranksRemaining = cols
      .filter((c) => c.label === null)
      .flatMap((c) => c.cards)
      .filter((c) => [7, 8, 9, 10].includes(c.rank))
      .map((c) => c.rank)
      .sort((a, b) => a - b);
    expect(ranksRemaining).toEqual([7, 8, 9, 10]);
    expect(cols.filter((c) => c.label === null && c.cards.some((x) => [7, 8, 9, 10].includes(x.rank)))).toHaveLength(4);
    expect(flattenColumns(cols).map((c) => c.id).sort()).toEqual(hand.map((c) => c.id).sort());
  });

  it("canBeatPattern 可用于按钮置灰预览", () => {
    const prev = evaluateHand([C(9, 3, 2) as Card], 2);
    const small = evaluateHand([C(3, 3, 2) as Card], 2);
    expect(canBeatPattern(small, prev)).toBe(false);
  });
});

describe("倒计时同步（DECISIONS I82）", () => {
  it("clockOverride 事件覆盖同一回合的倒计时基线（Bot 回合与实际出牌时刻同步）", () => {
    const base = snapshot();
    base.lastSeqNo = 10;
    const v0 = viewFromSnapshot(base);
    // 新回合：服务端给出 30s（真人默认时限）
    const r1 = applyEventBatch(v0, [ev(11, "TURN_CHANGED", 1, { turnSeq: 5, remainingMs: 30_000, deadlineMs: 1, phase: "R_PLAYING" })], 1);
    if (r1.kind !== "applied") throw new Error("expected applied");
    const v1 = r1.view;
    expect(v1.turnEndsAtLocal).not.toBeNull();
    const firstBase = v1.turnEndsAtLocal!;
    // 同一回合的服务端校正（Bot 实际延迟 2s）：必须覆盖基线
    const r2 = applyEventBatch(v1, [ev(12, "TURN_CHANGED", 1, { turnSeq: 5, remainingMs: 2_000, deadlineMs: 1, phase: "R_PLAYING", clockOverride: true })], 1);
    if (r2.kind !== "applied") throw new Error("expected applied");
    const v2 = r2.view;
    // 基线被覆盖为“收到时刻 + 2s”，而不是保留 30s
    expect(v2.turnEndsAtLocal).not.toBe(firstBase);
    expect(v2.turnEndsAtLocal!).toBeLessThan(firstBase);
    expect(v2.snapshot.table.turnRemainingMs).toBe(2_000);
  });

  it("普通重复事件不重置同一回合的倒计时基线", () => {
    const base = snapshot();
    base.lastSeqNo = 10;
    const v0 = viewFromSnapshot(base);
    const r1 = applyEventBatch(v0, [ev(11, "TURN_CHANGED", 1, { turnSeq: 5, remainingMs: 30_000, deadlineMs: 1, phase: "R_PLAYING" })], 1);
    if (r1.kind !== "applied") throw new Error("expected applied");
    const v1 = r1.view;
    const base1 = v1.turnEndsAtLocal;
    // 同一回合、无校正标记的重复事件 → 基线不变
    const r2 = applyEventBatch(v1, [ev(12, "TURN_CHANGED", 1, { turnSeq: 5, remainingMs: 30_000, deadlineMs: 1, phase: "R_PLAYING" })], 1);
    if (r2.kind !== "applied") throw new Error("expected applied");
    expect(r2.view.turnEndsAtLocal).toBe(base1);
  });
});
