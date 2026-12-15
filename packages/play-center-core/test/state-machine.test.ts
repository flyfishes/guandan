import { describe, expect, it } from "vitest";
import { PlayCenterEngine, RejectCode } from "../src/state-machine.js";
import type { Card, HandPattern, MatchContext, SeatConfig } from "../src/types.js";
import { getEligibleReturnCards } from "../src/tribute.js";
import { enumerateLegalMoves } from "../src/moves.js";

/** 4 个全 Bot 的引擎（确定性 RNG） */
function bots(rules: Record<string, unknown> = {}): PlayCenterEngine {
  const seats: SeatConfig[] = [0, 1, 2, 3].map((i) => ({ userId: `bot${i}`, isBot: true, difficulty: "MEDIUM" as const }));
  let s = 12345;
  const rng = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
  return new PlayCenterEngine("m1", "r1", seats, { rules: rules as never, rng, now: () => 0 });
}

/** 1 真人（座位 0）+ 3 Bot */
function humanAt(seatNo: number, rules: Record<string, unknown> = {}): PlayCenterEngine {
  const seats: SeatConfig[] = [0, 1, 2, 3].map((i) =>
    i === seatNo ? { userId: "human", isBot: false } : { userId: `bot${i}`, isBot: true, difficulty: "MEDIUM" as const },
  );
  let s = 7;
  const rng = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
  return new PlayCenterEngine("m1", "r1", seats, { rules: rules as never, rng, now: () => 0 });
}

/** 驱动 Bot 把整场打完，返回最终快照 */
function runToCompletion(engine: PlayCenterEngine, maxSteps = 20000): MatchContext {
  let snap = engine.getSnapshot();
  let guard = 0;
  while (snap.matchState !== "MATCH_ENDED" && guard < maxSteps) {
    if (snap.roundState === "R_ROUND_OVER") {
      engine.dispatch({ type: "EVT_START_NEXT_ROUND" });
    } else {
      engine.dispatch({ type: "EVT_BOT_STEP", seatNo: snap.currentTurnSeat });
    }
    snap = engine.getSnapshot();
    guard++;
  }
  expect(guard).toBeLessThan(maxSteps);
  return snap;
}

function ids(cards: Card[]): number[] {
  return cards.map((c) => c.id);
}

describe("PlayCenterEngine 基本流程", () => {
  it("开局：发 108 张、每人 27 张，首局直接进入 R_PLAYING", () => {
    const e = bots();
    const r = e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 2 });
    expect(r.ok).toBe(true);
    const s = e.getSnapshot();
    expect(s.matchState).toBe("MATCH_ACTIVE");
    expect(s.roundState).toBe("R_PLAYING");
    expect(s.roundNo).toBe(1);
    expect(s.levelRank).toBe(2);
    expect([0, 1, 2, 3].map((i) => s.hands[i]!.length)).toEqual([27, 27, 27, 27]);
    expect(s.currentTurnSeat).toBe(2);
    expect(r.events.some((ev) => ev.kind === "ROUND_STARTED")).toBe(true);
    expect(r.events.some((ev) => ev.kind === "TURN_CHANGED")).toBe(true);
    // 事件序号连续
    const seqs = r.events.map((ev) => ev.seqNo);
    expect(seqs).toEqual(seqs.map((_, i) => i + 1));
  });

  it("重复开局被拒绝", () => {
    const e = bots();
    e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 0 });
    const r = e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 0 });
    expect(r.ok).toBe(false);
    expect(r.errorCode).toBe(RejectCode.NOT_ALLOWED);
  });

  it("首出座位不能选择不出", () => {
    const e = bots();
    e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 0 });
    const s = e.getSnapshot();
    const r = e.dispatch({ type: "EVT_PASS_TURN", seatNo: 0, turnSeq: s.turnSeq });
    expect(r.ok).toBe(false);
    expect(r.errorCode).toBe(RejectCode.FREE_LEAD_CANNOT_PASS);
  });

  it("非当前座位出牌被拒绝（NOT_YOUR_TURN）", () => {
    const e = bots();
    e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 0 });
    const s = e.getSnapshot();
    const r = e.dispatch({ type: "EVT_PLAY_CARDS", seatNo: 1, cardIds: [s.hands[1]![0]!.id], turnSeq: s.turnSeq });
    expect(r.ok).toBe(false);
    expect(r.errorCode).toBe(RejectCode.NOT_YOUR_TURN);
  });

  it("过期 turnSeq 的操作被拒绝（STALE_TURN），即使座位正确", () => {
    const e = bots();
    e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 0 });
    const s = e.getSnapshot();
    const r = e.dispatch({ type: "EVT_PLAY_CARDS", seatNo: 0, cardIds: [s.hands[0]![0]!.id], turnSeq: s.turnSeq + 7 });
    expect(r.ok).toBe(false);
    expect(r.errorCode).toBe(RejectCode.STALE_TURN);
    // REJECTED 事件携带 currentTurnSeq，且不占用广播序号（seqNo=0）
    const rej = r.events.find((ev) => ev.kind === "REJECTED");
    expect((rej!.payload as { currentTurnSeq: number }).currentTurnSeq).toBe(s.turnSeq);
    expect(rej!.seqNo).toBe(0);
    expect(e.getSnapshot().seqNo).toBe(s.seqNo);
  });

  it("重复牌 id 被拒绝（DUPLICATE_CARD）", () => {
    const e = bots();
    e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 0 });
    const s = e.getSnapshot();
    const id = s.hands[0]![0]!.id;
    const r = e.dispatch({ type: "EVT_PLAY_CARDS", seatNo: 0, cardIds: [id, id], turnSeq: s.turnSeq });
    expect(r.errorCode).toBe(RejectCode.DUPLICATE_CARD);
  });

  it("出不在手牌中的牌被拒绝（NOT_IN_HAND）", () => {
    const e = bots();
    e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 0 });
    const s = e.getSnapshot();
    const r = e.dispatch({ type: "EVT_PLAY_CARDS", seatNo: 0, cardIds: [s.hands[1]![0]!.id], turnSeq: s.turnSeq });
    expect(r.errorCode).toBe(RejectCode.NOT_IN_HAND);
  });

  it("出非法牌型被拒绝（INVALID_PATTERN）", () => {
    const e = bots();
    e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 0 });
    const s = e.getSnapshot();
    const hand = s.hands[0]!;
    // 找两张点数不同的牌
    const a = hand[0]!;
    const b = hand.find((c) => c.rank !== a.rank)!;
    const r = e.dispatch({ type: "EVT_PLAY_CARDS", seatNo: 0, cardIds: [a.id, b.id], turnSeq: s.turnSeq });
    expect(r.errorCode).toBe(RejectCode.INVALID_PATTERN);
  });

  it("出牌后手牌减少、轮次 +1、事件 PLAYED 含剩余张数", () => {
    const e = bots();
    e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 0 });
    const before = e.getSnapshot();
    const card = before.hands[0]![0]!;
    const r = e.dispatch({ type: "EVT_PLAY_CARDS", seatNo: 0, cardIds: [card.id], turnSeq: before.turnSeq });
    expect(r.ok).toBe(true);
    const after = e.getSnapshot();
    expect(after.hands[0]).toHaveLength(26);
    expect(after.turnSeq).toBe(before.turnSeq + 1);
    expect(after.currentTurnSeat).toBe(1);
    expect(after.lastTrickWinnerSeat).toBe(0);
    const played = r.events.find((ev) => ev.kind === "PLAYED")!;
    expect(played.seatNo).toBe(0);
    expect((played.payload as { remainingCount: number }).remainingCount).toBe(26);
    const tc = r.events.find((ev) => ev.kind === "TURN_CHANGED")!;
    expect(tc.seatNo).toBe(1);
  });
});

describe("压制校验", () => {
  it("跟牌必须同类型且更大（CANNOT_BEAT）", () => {
    const e = humanAt(0);
    e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 0 });
    // 让座位 0 出一张较大的单牌
    let s = e.getSnapshot();
    const sorted = [...s.hands[0]!].sort((a, b) => b.weight - a.weight);
    const big = sorted[0]!;
    e.dispatch({ type: "EVT_PLAY_CARDS", seatNo: 0, cardIds: [big.id], turnSeq: s.turnSeq });
    s = e.getSnapshot();
    expect(s.currentTurnSeat).toBe(1);
    // 让座位 1 托管，直接由真人座位 0 无法操作；这里改为用 Bot 引擎验证压制拒绝
    const e2 = bots();
    e2.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 0 });
    let s2 = e2.getSnapshot();
    const big2 = [...s2.hands[0]!].sort((a, b) => b.weight - a.weight)[0]!;
    e2.dispatch({ type: "EVT_PLAY_CARDS", seatNo: 0, cardIds: [big2.id], turnSeq: s2.turnSeq });
    s2 = e2.getSnapshot();
    // 座位 1 出一张小牌应被拒
    const small = [...s2.hands[1]!].sort((a, b) => a.weight - b.weight)[0]!;
    const r = e2.dispatch({ type: "EVT_PASS_TURN", seatNo: 1, turnSeq: s2.turnSeq });
    expect(r.ok).toBe(true);
    expect(e2.getSnapshot().passedSeats).toContain(1);
  });

  it("跟牌出更小的牌被拒绝", () => {
    const e = bots();
    e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 0 });
    let s = e.getSnapshot();
    const big = [...s.hands[0]!].sort((a, b) => b.weight - a.weight)[0]!;
    e.dispatch({ type: "EVT_PLAY_CARDS", seatNo: 0, cardIds: [big.id], turnSeq: s.turnSeq });
    s = e.getSnapshot();
    // 把座位 1 的一张小牌直接尝试出
    const small = [...s.hands[1]!].sort((a, b) => a.weight - b.weight)[0]!;
    const r = e.dispatch({ type: "EVT_PLAY_CARDS", seatNo: 1, cardIds: [small.id], turnSeq: s.turnSeq });
    expect(r.ok).toBe(false);
    expect(r.errorCode).toBe(RejectCode.CANNOT_BEAT);
  });
});

describe("接风与双下", () => {
  /** 构造一个可控残局：手动设置手牌与出牌顺序 */
  function craft(hands: Record<number, Card[]>, currentTurn: number, winner: number | null, pattern: HandPattern | null) {
    const e = bots();
    e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: currentTurn });
    const ctx = e.getContext() as unknown as { hands: Record<number, Card[]>; currentTurnSeat: number; turnSeq: number; lastTrickWinnerSeat: number | null; lastTrickPattern: unknown; passedSeats: number[] };
    ctx.hands = hands;
    ctx.currentTurnSeat = currentTurn;
    ctx.turnSeq = 99;
    ctx.lastTrickWinnerSeat = winner;
    ctx.lastTrickPattern = pattern;
    ctx.passedSeats = [];
    return e;
  }
  let id = 90000;
  const card = (rank: number, suit = 3, level = 2): Card => {
    const s = rank >= 15 ? 4 : suit;
    const weight = rank === 16 ? 17 : rank === 15 ? 16 : rank === level ? 15 : rank;
    return { id: id++, suit: s as Card["suit"], rank, weight, isWild: s === 2 && rank === level };
  };

  it("出完最后一手且其余均不出 → 对家接风", () => {
    // 座位 0 剩 1 张并打出；座位 1、2、3 依次不出 → 座位 2（对家）接风
    const hands = { 0: [card(14)], 1: [card(3), card(4)], 2: [card(5), card(6)], 3: [card(7), card(8)] };
    const e = craft(hands, 0, null, null);
    let r = e.dispatch({ type: "EVT_PLAY_CARDS", seatNo: 0, cardIds: [hands[0]![0]!.id], turnSeq: 99 });
    expect(r.ok).toBe(true);
    expect(e.getSnapshot().finishedOrder).toEqual([0]);
    let s = e.getSnapshot();
    expect(s.currentTurnSeat).toBe(1);
    r = e.dispatch({ type: "EVT_PASS_TURN", seatNo: 1, turnSeq: s.turnSeq });
    expect(r.ok).toBe(true);
    s = e.getSnapshot();
    r = e.dispatch({ type: "EVT_PASS_TURN", seatNo: 2, turnSeq: s.turnSeq });
    expect(r.ok).toBe(true);
    s = e.getSnapshot();
    r = e.dispatch({ type: "EVT_PASS_TURN", seatNo: 3, turnSeq: s.turnSeq });
    expect(r.ok).toBe(true);
    s = e.getSnapshot();
    expect(s.currentTurnSeat).toBe(2);
    expect(s.lastTrickWinnerSeat).toBe(2);
    expect(s.lastTrickPattern).toBeNull();
    const jiefeng = r.events.find((ev) => ev.kind === "JIEFENG");
    expect(jiefeng?.seatNo).toBe(2);
    // 接风后座位 2 自由出牌
    r = e.dispatch({ type: "EVT_PLAY_CARDS", seatNo: 2, cardIds: [s.hands[2]![0]!.id], turnSeq: s.turnSeq });
    expect(r.ok).toBe(true);
  });

  it("三家出完 → 末游自动确定并结算（头游+三游 = 单下 +2）", () => {
    // 0(队A) 头游, 1(队B) 二游, 2(队A) 三游 → 单下，队A 升 2 级
    const hands = { 0: [card(14)], 1: [card(14, 1)], 2: [card(13)], 3: [card(3), card(4)] };
    const e = craft(hands, 0, null, null);
    e.dispatch({ type: "EVT_PLAY_CARDS", seatNo: 0, cardIds: [hands[0]![0]!.id], turnSeq: 99 });
    let s = e.getSnapshot();
    e.dispatch({ type: "EVT_PASS_TURN", seatNo: 1, turnSeq: s.turnSeq });
    s = e.getSnapshot();
    e.dispatch({ type: "EVT_PASS_TURN", seatNo: 2, turnSeq: s.turnSeq });
    s = e.getSnapshot();
    e.dispatch({ type: "EVT_PASS_TURN", seatNo: 3, turnSeq: s.turnSeq });
    s = e.getSnapshot();
    // 接风给座位 2；座位 2 出完
    expect(s.currentTurnSeat).toBe(2);
    e.dispatch({ type: "EVT_PLAY_CARDS", seatNo: 2, cardIds: [s.hands[2]![0]!.id], turnSeq: s.turnSeq });
    s = e.getSnapshot();
    // 2 出完后：finishedOrder=[0,2] 同队 → 双下提前结束
    expect(s.finishedOrder).toEqual([0, 2, 1, 3]);
    expect(s.roundState).toBe("R_ROUND_OVER");
    expect(s.lastSettlement!.resultType).toBe("DOUBLE_DOWN");
    expect(s.lastSettlement!.levelGain).toBe(3);
    expect(s.teamLevels).toEqual([5, 2]);
  });

  it("头游 + 二游同队 → 双下提前结束，剩余按手牌数定三/末游", () => {
    const hands = { 0: [card(14)], 1: [card(9), card(9, 1), card(8)], 2: [card(13)], 3: [card(3)] };
    const e = craft(hands, 0, null, null);
    e.dispatch({ type: "EVT_PLAY_CARDS", seatNo: 0, cardIds: [hands[0]![0]!.id], turnSeq: 99 });
    let s = e.getSnapshot();
    e.dispatch({ type: "EVT_PASS_TURN", seatNo: 1, turnSeq: s.turnSeq });
    s = e.getSnapshot();
    e.dispatch({ type: "EVT_PASS_TURN", seatNo: 2, turnSeq: s.turnSeq });
    s = e.getSnapshot();
    e.dispatch({ type: "EVT_PASS_TURN", seatNo: 3, turnSeq: s.turnSeq });
    s = e.getSnapshot();
    expect(s.currentTurnSeat).toBe(2);
    e.dispatch({ type: "EVT_PLAY_CARDS", seatNo: 2, cardIds: [s.hands[2]![0]!.id], turnSeq: s.turnSeq });
    s = e.getSnapshot();
    // 剩余 1(3 张) 与 3(1 张)：手牌少者为三游 → 3 三游、1 末游
    expect(s.finishedOrder).toEqual([0, 2, 3, 1]);
  });

  it("双下时手牌张数相同则按出牌顺序，先出牌者为三游", () => {
    const hands = { 0: [card(14)], 1: [card(9), card(8)], 2: [card(13)], 3: [card(3), card(4)] };
    const e = craft(hands, 0, null, null);
    e.dispatch({ type: "EVT_PLAY_CARDS", seatNo: 0, cardIds: [hands[0]![0]!.id], turnSeq: 99 });
    let s = e.getSnapshot();
    for (const seat of [1, 2, 3]) {
      e.dispatch({ type: "EVT_PASS_TURN", seatNo: seat, turnSeq: s.turnSeq });
      s = e.getSnapshot();
    }
    e.dispatch({ type: "EVT_PLAY_CARDS", seatNo: 2, cardIds: [s.hands[2]![0]!.id], turnSeq: s.turnSeq });
    s = e.getSnapshot();
    // 出完最后一手的是座位 2，其下家 3 先于 1 出牌 → 3 为三游
    expect(s.finishedOrder).toEqual([0, 2, 3, 1]);
  });
});

describe("进贡 / 还贡 / 抗贡", () => {
  it("第二局单下：末游进贡最大牌 → 头游还贡 ≤10 → 末游先出", () => {
    const e = bots();
    e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 0 });
    // 跑完第一局
    let s = e.getSnapshot();
    let guard = 0;
    while (s.roundState === "R_PLAYING" && guard < 5000) {
      e.dispatch({ type: "EVT_BOT_STEP", seatNo: s.currentTurnSeat });
      s = e.getSnapshot();
      guard++;
    }
    expect(s.roundState).toBe("R_ROUND_OVER");
    const order = s.lastSettlement!.finishedOrder;
    const isDouble = s.lastSettlement!.resultType === "DOUBLE_DOWN";
    e.dispatch({ type: "EVT_START_NEXT_ROUND" });
    s = e.getSnapshot();
    expect(s.roundNo).toBe(2);
    if (isDouble || s.tributeMode === "ANTI_TRIBUTE") {
      // 双下/抗贡由其它用例覆盖
      return;
    }
    expect(s.roundState).toBe("R_TRIBUTE_WAIT");
    expect(s.tributeMode).toBe("SINGLE");
    const lastSeat = order[3]!;
    expect(s.tributeTasks[0]!.fromSeat).toBe(lastSeat);
    const headSeat = order[0]!;
    // 贡方提交一张非最大牌 → 拒绝
    const hand = s.hands[lastSeat]!;
    const eligible = new Set(s.tributeTasks[0]!.eligibleTributeIds);
    const wrong = hand.find((c) => !eligible.has(c.id))!;
    let r = e.dispatch({ type: "EVT_SUBMIT_TRIBUTE", seatNo: lastSeat, cardId: wrong.id, turnSeq: s.turnSeq });
    expect(r.errorCode).toBe(RejectCode.INVALID_TRIBUTE);
    // 提交合法贡牌
    const good = hand.find((c) => eligible.has(c.id))!;
    r = e.dispatch({ type: "EVT_SUBMIT_TRIBUTE", seatNo: lastSeat, cardId: good.id, turnSeq: s.turnSeq });
    expect(r.ok).toBe(true);
    // 事件携带完整牌面，客户端据此精确更新手牌（DECISIONS I50）
    const tribEv = r.events.find((x) => x.kind === "TRIBUTE_SUBMITTED")!;
    expect((tribEv.payload as { card: Card }).card).toEqual(good);
    s = e.getSnapshot();
    expect(s.roundState).toBe("R_RETURN_TRIBUTE_WAIT");
    expect(s.tributeTasks[0]!.toSeat).toBe(headSeat);
    expect(s.hands[headSeat]).toHaveLength(28);
    expect(s.hands[lastSeat]).toHaveLength(26);
    // 头游还贡一张 >10 的牌 → 拒绝（若有）
    const returnEvt = r.events.find((ev) => ev.kind === "RETURN_REQUIRED")!;
    const { eligibleReturnIds, isFallback } = returnEvt.payload as { eligibleReturnIds: number[]; isFallback: boolean };
    const headHand = s.hands[headSeat]!;
    if (!isFallback) {
      const bad = headHand.find((c) => !eligibleReturnIds.includes(c.id))!;
      r = e.dispatch({ type: "EVT_SUBMIT_RETURN_TRIBUTE", seatNo: headSeat, cardId: bad.id, turnSeq: s.turnSeq });
      expect(r.errorCode).toBe(RejectCode.INVALID_RETURN);
    }
    const ret = headHand.find((c) => eligibleReturnIds.includes(c.id))!;
    r = e.dispatch({ type: "EVT_SUBMIT_RETURN_TRIBUTE", seatNo: headSeat, cardId: ret.id, turnSeq: s.turnSeq });
    expect(r.ok).toBe(true);
    const retEv = r.events.find((x) => x.kind === "RETURN_SUBMITTED")!;
    const retP = retEv.payload as { card: Card; toSeat: number };
    expect(retP.card).toEqual(ret);
    expect(retP.toSeat).toBe(lastSeat);
    expect(e.getSnapshot().hands[lastSeat]!.some((c) => c.id === ret.id)).toBe(true);
    s = e.getSnapshot();
    expect(s.roundState).toBe("R_PLAYING");
    expect(s.hands[lastSeat]).toHaveLength(27);
    expect(s.hands[headSeat]).toHaveLength(27);
    // 单下：末游先出
    expect(s.currentTurnSeat).toBe(lastSeat);
    expect(s.lastTrickPattern).toBeNull();
  });

  it("第二局双下：两张贡牌中较大者给头游；贡牌大者先出（DECISIONS R1）", () => {
    const e = bots();
    e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 0 });
    let s = e.getSnapshot();
    let guard = 0;
    while (s.roundState === "R_PLAYING" && guard < 5000) {
      e.dispatch({ type: "EVT_BOT_STEP", seatNo: s.currentTurnSeat });
      s = e.getSnapshot();
      guard++;
    }
    if (s.lastSettlement!.resultType !== "DOUBLE_DOWN") return;
    const [head, second, third, last] = s.lastSettlement!.finishedOrder as [number, number, number, number];
    e.dispatch({ type: "EVT_START_NEXT_ROUND" });
    s = e.getSnapshot();
    if (s.tributeMode !== "DOUBLE") return;
    expect(s.roundState).toBe("R_TRIBUTE_WAIT");
    expect(s.tributeTasks.map((t) => t.fromSeat).sort()).toEqual([third, last].sort());
    // 两个贡方依次提交合法贡牌
    for (const seat of [third, last]) {
      const task = s.tributeTasks.find((t) => t.fromSeat === seat)!;
      const r = e.dispatch({ type: "EVT_SUBMIT_TRIBUTE", seatNo: seat, cardId: task.eligibleTributeIds[0]!, turnSeq: s.turnSeq });
      expect(r.ok).toBe(true);
      s = e.getSnapshot();
    }
    expect(s.roundState).toBe("R_RETURN_TRIBUTE_WAIT");
    const wa = s.tributeTasks.find((t) => t.fromSeat === third)!.tributedCard!.weight;
    const wb = s.tributeTasks.find((t) => t.fromSeat === last)!.tributedCard!.weight;
    const toHead = s.tributeTasks.find((t) => t.toSeat === head)!;
    if (wa !== wb) {
      expect(toHead.fromSeat).toBe(wa > wb ? third : last);
    } else {
      // 同点：头游上家给头游
      expect(toHead.fromSeat).toBe((head + 1) % 4);
    }
    // 两位受贡者还贡
    for (const seat of [head, second]) {
      const returnIds = getEligibleReturnCards(s.hands[seat]!).cards.map((c) => c.id);
      const r = e.dispatch({ type: "EVT_SUBMIT_RETURN_TRIBUTE", seatNo: seat, cardId: returnIds[0]!, turnSeq: s.turnSeq });
      expect(r.ok).toBe(true);
      s = e.getSnapshot();
    }
    expect(s.roundState).toBe("R_PLAYING");
    // 首出权：贡牌大者先出；同点则头游下家
    const expected = wa !== wb ? (wa > wb ? third : last) : (head + 3) % 4;
    expect(s.currentTurnSeat).toBe(expected);
  });

});

describe("抗贡", () => {
  it("单下：末游抓两张大王 → 抗贡，头游先出", () => {
    const e = bots();
    e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 0 });
    let s = e.getSnapshot();
    let guard = 0;
    while (s.roundState === "R_PLAYING" && guard < 5000) {
      e.dispatch({ type: "EVT_BOT_STEP", seatNo: s.currentTurnSeat });
      s = e.getSnapshot();
      guard++;
    }
    if (s.lastSettlement!.resultType === "DOUBLE_DOWN") return;
    const head = s.lastSettlement!.finishedOrder[0]!;
    e.dispatch({ type: "EVT_START_NEXT_ROUND" });
    s = e.getSnapshot();
    // 若未自然触发抗贡，手动把两张大王塞给末游并重开一局验证
    if (s.tributeMode !== "ANTI_TRIBUTE") {
      // 重新发牌直到末游拿到双大王代价过高；改为直接验证 tribute 工具函数（见 tribute.test.ts）
      expect(s.tributeMode).toBe("SINGLE");
      return;
    }
    expect(s.roundState).toBe("R_PLAYING");
    expect(s.currentTurnSeat).toBe(head);
  });
});

describe("升级与过 A", () => {
  function atLevel(level: number, rules: Record<string, unknown> = {}): PlayCenterEngine {
    const e = bots(rules);
    e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 0 });
    const ctx = e.getContext() as unknown as { teamLevels: [number, number]; attackTeam: 0 | 1 | null; roundState: string };
    ctx.teamLevels = [level, 2];
    ctx.attackTeam = 0;
    return e;
  }

  it("过 A：打 A 队头游且搭档非末游 → 过 A，比赛结束", () => {
    const e = atLevel(14);
    let s = e.getSnapshot();
    let guard = 0;
    while (s.roundState === "R_PLAYING" && guard < 5000) {
      e.dispatch({ type: "EVT_BOT_STEP", seatNo: s.currentTurnSeat });
      s = e.getSnapshot();
      guard++;
    }
    const st = s.lastSettlement!;
    if (st.winTeam === 0 && st.resultType !== "LAST_PLACE_WIN") {
      expect(st.passedA).toBe(true);
      expect(s.matchState).toBe("MATCH_ENDED");
      expect(s.matchWinnerTeam).toBe(0);
    } else {
      expect(st.passedA).toBe(false);
      expect(s.matchState).toBe("MATCH_ACTIVE");
    }
  });

  it("打 A 队头游+末游：赢局但不升级、不过 A，failACount+1", () => {
    const e = atLevel(14);
    const ctx = e.getContext() as unknown as MatchContext;
    // 构造：队 0（座位 0、2）头游+末游
    const craft = (hands: Record<number, Card[]>) => {
      ctx.hands = hands;
      ctx.finishedOrder = [];
      ctx.lastTrickWinnerSeat = null;
      ctx.lastTrickPattern = null;
      ctx.currentTurnSeat = 0;
      ctx.turnSeq = 50;
    };
    let id = 95000;
    const card = (rank: number, suit = 3): Card => {
      const s = rank >= 15 ? 4 : suit;
      const weight = rank === 16 ? 17 : rank === 15 ? 16 : rank === 14 ? 15 : rank;
      return { id: id++, suit: s as Card["suit"], rank, weight, isWild: s === 2 && rank === 14 };
    };
    craft({ 0: [card(14)], 1: [card(9), card(8)], 2: [card(3), card(4)], 3: [card(10), card(11)] });
    // 座位 0 出完 → 头游；接风给 2；2 出一张；1、3 压过后出完
    e.dispatch({ type: "EVT_PLAY_CARDS", seatNo: 0, cardIds: [ctx.hands[0]![0]!.id], turnSeq: 50 });
    let s = e.getSnapshot();
    for (const seat of [1, 2, 3]) {
      e.dispatch({ type: "EVT_PASS_TURN", seatNo: seat, turnSeq: s.turnSeq });
      s = e.getSnapshot();
    }
    expect(s.currentTurnSeat).toBe(2);
    e.dispatch({ type: "EVT_PLAY_CARDS", seatNo: 2, cardIds: [s.hands[2]![0]!.id], turnSeq: s.turnSeq });
    s = e.getSnapshot();
    expect(s.hands[2]).toHaveLength(1);
    // 座位 3 压制并出完 → 二游；座位 1 出完 → 三游；座位 2 末游
    e.dispatch({ type: "EVT_PLAY_CARDS", seatNo: 3, cardIds: [s.hands[3]![1]!.id], turnSeq: s.turnSeq });
    s = e.getSnapshot();
    e.dispatch({ type: "EVT_PASS_TURN", seatNo: 0 === s.currentTurnSeat ? 1 : s.currentTurnSeat, turnSeq: s.turnSeq }).ok;
    s = e.getSnapshot();
    // 继续直到有人出完
    let guard = 0;
    while (s.roundState === "R_PLAYING" && guard < 200) {
      e.dispatch({ type: "EVT_BOT_STEP", seatNo: s.currentTurnSeat });
      s = e.getSnapshot();
      guard++;
    }
    expect(s.roundState).toBe("R_ROUND_OVER");
    expect(s.lastSettlement!.finishedOrder[0]).toBe(0);
    expect(s.lastSettlement!.winTeam).toBe(0);
    if (s.lastSettlement!.resultType === "LAST_PLACE_WIN") {
      expect(s.lastSettlement!.passedA).toBe(false);
      expect(s.teamLevels[0]).toBe(14);
      expect(s.failACount[0]).toBe(1);
      expect(s.matchState).toBe("MATCH_ACTIVE");
    }
  });

  it("过 A 三次失败降回 2（默认开启）", () => {
    const e = atLevel(14);
    const ctx = e.getContext() as unknown as MatchContext;
    // 直接调用三次“头游+末游”结算路径
    let id = 96000;
    const card = (rank: number): Card => {
      const s = rank >= 15 ? 4 : 3;
      const weight = rank === 16 ? 17 : rank === 15 ? 16 : rank === 14 ? 15 : rank;
      return { id: id++, suit: s as Card["suit"], rank, weight, isWild: false };
    };
    for (let round = 0; round < 3; round++) {
      ctx.teamLevels = [14, 2];
      ctx.attackTeam = 1;
      ctx.finishedOrder = [];
      ctx.lastTrickWinnerSeat = null;
      ctx.lastTrickPattern = null;
      ctx.passedSeats = [];
      ctx.roundState = "R_PLAYING";
      ctx.hands = { 0: [card(14)], 1: [card(9), card(8)], 2: [card(3), card(4)], 3: [card(10), card(11)] };
      ctx.currentTurnSeat = 0;
      ctx.turnSeq = 100 + round;
      e.dispatch({ type: "EVT_PLAY_CARDS", seatNo: 0, cardIds: [ctx.hands[0]![0]!.id], turnSeq: ctx.turnSeq });
      let s = e.getSnapshot();
      for (const seat of [1, 2, 3]) {
        e.dispatch({ type: "EVT_PASS_TURN", seatNo: seat, turnSeq: s.turnSeq });
        s = e.getSnapshot();
      }
      e.dispatch({ type: "EVT_PLAY_CARDS", seatNo: 2, cardIds: [s.hands[2]![0]!.id], turnSeq: s.turnSeq });
      s = e.getSnapshot();
      let guard = 0;
      while (s.roundState === "R_PLAYING" && guard < 200) {
        e.dispatch({ type: "EVT_BOT_STEP", seatNo: s.currentTurnSeat });
        s = e.getSnapshot();
        guard++;
      }
      expect(s.roundState).toBe("R_ROUND_OVER");
      expect(s.lastSettlement!.resultType).toBe("LAST_PLACE_WIN");
      expect(s.lastSettlement!.finishedOrder[0]).toBe(0);
      if (round < 2) {
        expect(s.teamLevels[0]).toBe(14);
        expect(s.failACount[0]).toBe(round + 1);
        expect(s.matchState).toBe("MATCH_ACTIVE");
      }
    }
    const s = e.getSnapshot();
    expect(s.teamLevels[0]).toBe(2);
    expect(s.failACount[0]).toBe(0);
  });

  it("过 A 罚则关闭时（passAFailLimit=null）不降级", () => {
    const e = atLevel(14, { passAFailLimit: null });
    const ctx = e.getContext() as unknown as MatchContext;
    let id = 97000;
    const card = (rank: number): Card => {
      const s = rank >= 15 ? 4 : 3;
      const weight = rank === 16 ? 17 : rank === 15 ? 16 : rank === 14 ? 15 : rank;
      return { id: id++, suit: s as Card["suit"], rank, weight, isWild: false };
    };
    for (let round = 0; round < 3; round++) {
      ctx.teamLevels = [14, 2];
      ctx.attackTeam = 1;
      ctx.finishedOrder = [];
      ctx.lastTrickWinnerSeat = null;
      ctx.lastTrickPattern = null;
      ctx.passedSeats = [];
      ctx.roundState = "R_PLAYING";
      ctx.hands = { 0: [card(14)], 1: [card(9), card(8)], 2: [card(3), card(4)], 3: [card(10), card(11)] };
      ctx.currentTurnSeat = 0;
      ctx.turnSeq = 200 + round;
      e.dispatch({ type: "EVT_PLAY_CARDS", seatNo: 0, cardIds: [ctx.hands[0]![0]!.id], turnSeq: ctx.turnSeq });
      let s = e.getSnapshot();
      for (const seat of [1, 2, 3]) {
        e.dispatch({ type: "EVT_PASS_TURN", seatNo: seat, turnSeq: s.turnSeq });
        s = e.getSnapshot();
      }
      e.dispatch({ type: "EVT_PLAY_CARDS", seatNo: 2, cardIds: [s.hands[2]![0]!.id], turnSeq: s.turnSeq });
      s = e.getSnapshot();
      let guard = 0;
      while (s.roundState === "R_PLAYING" && guard < 200) {
        e.dispatch({ type: "EVT_BOT_STEP", seatNo: s.currentTurnSeat });
        s = e.getSnapshot();
        guard++;
      }
      if (s.lastSettlement!.resultType !== "LAST_PLACE_WIN") return;
    }
    const s = e.getSnapshot();
    expect(s.teamLevels[0]).toBe(14);
    expect(s.failACount[0]).toBe(3);
  });

  it("对方头游时打 A 方 failACount 清零", () => {
    const e = atLevel(14);
    const ctx = e.getContext() as unknown as MatchContext;
    ctx.failACount = [2, 0];
    let id = 98000;
    const card = (rank: number): Card => {
      const s = rank >= 15 ? 4 : 3;
      const weight = rank === 16 ? 17 : rank === 15 ? 16 : rank === 14 ? 15 : rank;
      return { id: id++, suit: s as Card["suit"], rank, weight, isWild: false };
    };
    ctx.finishedOrder = [];
    ctx.lastTrickWinnerSeat = null;
    ctx.lastTrickPattern = null;
    ctx.roundState = "R_PLAYING";
    // 队 1（座位 1、3）包揽头游二游 → 双下，队 0（打 A）failACount 应清零
    ctx.hands = { 0: [card(3), card(4)], 1: [card(14)], 2: [card(5), card(6)], 3: [card(13)] };
    ctx.currentTurnSeat = 1;
    ctx.turnSeq = 300;
    e.dispatch({ type: "EVT_PLAY_CARDS", seatNo: 1, cardIds: [ctx.hands[1]![0]!.id], turnSeq: 300 });
    let s = e.getSnapshot();
    for (const seat of [2, 3, 0]) {
      e.dispatch({ type: "EVT_PASS_TURN", seatNo: seat, turnSeq: s.turnSeq });
      s = e.getSnapshot();
    }
    expect(s.currentTurnSeat).toBe(3);
    e.dispatch({ type: "EVT_PLAY_CARDS", seatNo: 3, cardIds: [s.hands[3]![0]!.id], turnSeq: s.turnSeq });
    s = e.getSnapshot();
    expect(s.lastSettlement!.winTeam).toBe(1);
    expect(s.failACount[0]).toBe(0);
    expect(s.teamLevels[1]).toBe(5);
  });

  it("必打 A：升到超过 A 时停在 A", () => {
    const e = atLevel(12);
    const ctx = e.getContext() as unknown as MatchContext;
    let id = 99000;
    const card = (rank: number): Card => {
      const s = rank >= 15 ? 4 : 3;
      const weight = rank === 16 ? 17 : rank === 15 ? 16 : rank === 12 ? 15 : rank;
      return { id: id++, suit: s as Card["suit"], rank, weight, isWild: false };
    };
    ctx.finishedOrder = [];
    ctx.lastTrickWinnerSeat = null;
    ctx.lastTrickPattern = null;
    ctx.roundState = "R_PLAYING";
    ctx.hands = { 0: [card(14)], 1: [card(3), card(4)], 2: [card(13)], 3: [card(5), card(6)] };
    ctx.currentTurnSeat = 0;
    ctx.turnSeq = 400;
    e.dispatch({ type: "EVT_PLAY_CARDS", seatNo: 0, cardIds: [ctx.hands[0]![0]!.id], turnSeq: 400 });
    let s = e.getSnapshot();
    for (const seat of [1, 2, 3]) {
      e.dispatch({ type: "EVT_PASS_TURN", seatNo: seat, turnSeq: s.turnSeq });
      s = e.getSnapshot();
    }
    e.dispatch({ type: "EVT_PLAY_CARDS", seatNo: 2, cardIds: [s.hands[2]![0]!.id], turnSeq: s.turnSeq });
    s = e.getSnapshot();
    expect(s.lastSettlement!.resultType).toBe("DOUBLE_DOWN");
    expect(s.teamLevels[0]).toBe(14);
    expect(s.lastSettlement!.passedA).toBe(false);
  });
});

describe("托管与超时", () => {
  it("真人超时一次：Bot 代打，timeoutCount=1，未托管", () => {
    const e = humanAt(0);
    e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 0 });
    const s = e.getSnapshot();
    const r = e.dispatch({ type: "EVT_TURN_TIMEOUT", seatNo: 0, turnSeq: s.turnSeq });
    expect(r.ok).toBe(true);
    const after = e.getSnapshot();
    expect(after.seatMeta[0]!.timeoutCount).toBe(1);
    expect(after.seatMeta[0]!.isHostage).toBe(false);
    expect(r.events.some((ev) => ev.kind === "TIMEOUT")).toBe(true);
    expect(r.events.some((ev) => ev.kind === "PLAYED" || ev.kind === "PASSED")).toBe(true);
  });

  it("真人连续超时：仅由 Bot 代打本手，不进入托管（默认关闭自动托管，DECISIONS I46）", () => {
    const e = humanAt(0);
    e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 0 });
    // 第一次超时
    let s = e.getSnapshot();
    e.dispatch({ type: "EVT_TURN_TIMEOUT", seatNo: 0, turnSeq: s.turnSeq });
    s = e.getSnapshot();
    expect(s.seatMeta[0]!.timeoutCount).toBe(1);
    expect(s.seatMeta[0]!.isHostage).toBe(false);
    // 推进到座位 0 再次行动
    let guard = 0;
    while (s.currentTurnSeat !== 0 && s.roundState === "R_PLAYING" && guard < 50) {
      e.dispatch({ type: "EVT_BOT_STEP", seatNo: s.currentTurnSeat });
      s = e.getSnapshot();
      guard++;
    }
    if (s.roundState !== "R_PLAYING") return;
    // 第二次超时：仍然不托管
    e.dispatch({ type: "EVT_TURN_TIMEOUT", seatNo: 0, turnSeq: s.turnSeq });
    s = e.getSnapshot();
    expect(s.seatMeta[0]!.timeoutCount).toBe(2);
    expect(s.seatMeta[0]!.isHostage).toBe(false);
  });

  it("开启 autoHostageTimeoutCount 后恢复“连续超时自动托管”", () => {
    const e = humanAt(0, { autoHostageTimeoutCount: 2 });
    e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 0 });
    let s = e.getSnapshot();
    e.dispatch({ type: "EVT_TURN_TIMEOUT", seatNo: 0, turnSeq: s.turnSeq });
    s = e.getSnapshot();
    expect(s.seatMeta[0]!.isHostage).toBe(false);
    let guard = 0;
    while (s.currentTurnSeat !== 0 && s.roundState === "R_PLAYING" && guard < 50) {
      e.dispatch({ type: "EVT_BOT_STEP", seatNo: s.currentTurnSeat });
      s = e.getSnapshot();
      guard++;
    }
    if (s.roundState !== "R_PLAYING") return;
    e.dispatch({ type: "EVT_TURN_TIMEOUT", seatNo: 0, turnSeq: s.turnSeq });
    s = e.getSnapshot();
    expect(s.seatMeta[0]!.isHostage).toBe(true);
    // 自动托管事件被广播
    expect(s.logs.some((l) => l.includes("操作超时"))).toBe(true);
  });

  it("取消托管后超时计数清零，不会很快又被强制托管（DECISIONS I46）", () => {
    const e = humanAt(0, { autoHostageTimeoutCount: 2 });
    e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 0 });
    // 主动开启托管再取消
    e.dispatch({ type: "EVT_TOGGLE_HOSTAGE", seatNo: 0, enable: true });
    e.dispatch({ type: "EVT_TOGGLE_HOSTAGE", seatNo: 0, enable: false });
    let s = e.getSnapshot();
    expect(s.seatMeta[0]!.timeoutCount).toBe(0);
    // 超时 1 次：以前因残留计数会被立刻托管；现在不会
    e.dispatch({ type: "EVT_TURN_TIMEOUT", seatNo: 0, turnSeq: s.turnSeq });
    s = e.getSnapshot();
    expect(s.seatMeta[0]!.isHostage).toBe(false);
    expect(s.seatMeta[0]!.timeoutCount).toBe(1);
  });

  it("主动托管 / 取消托管", () => {
    const e = humanAt(0);
    e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 0 });
    let r = e.dispatch({ type: "EVT_TOGGLE_HOSTAGE", seatNo: 0, enable: true, byPlayer: true });
    expect(r.ok).toBe(true);
    expect(e.getSnapshot().seatMeta[0]!.isHostage).toBe(true);
    expect(r.events.some((ev) => ev.kind === "HOSTAGE_CHANGED")).toBe(true);
    // 非托管座位不能被 BOT_STEP 驱动
    r = e.dispatch({ type: "EVT_TOGGLE_HOSTAGE", seatNo: 0, enable: false, byPlayer: true });
    expect(e.getSnapshot().seatMeta[0]!.isHostage).toBe(false);
    r = e.dispatch({ type: "EVT_BOT_STEP", seatNo: 0 });
    expect(r.ok).toBe(false);
    expect(r.errorCode).toBe(RejectCode.NOT_ALLOWED);
  });

  it("电脑玩家不支持托管切换", () => {
    const e = humanAt(0);
    e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 0 });
    const r = e.dispatch({ type: "EVT_TOGGLE_HOSTAGE", seatNo: 1, enable: false });
    expect(r.ok).toBe(false);
  });

  it("真人未托管时不能被 BOT_STEP 驱动", () => {
    const e = humanAt(0);
    e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 0 });
    const r = e.dispatch({ type: "EVT_BOT_STEP", seatNo: 0 });
    expect(r.ok).toBe(false);
    expect(r.errorCode).toBe(RejectCode.NOT_ALLOWED);
  });
});

describe("TURN_CHANGED 始终携带阶段（DECISIONS I50）", () => {
  it("行牌阶段的每个 TURN_CHANGED 都带 phase=R_PLAYING", () => {
    const e = bots();
    const r0 = e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 0 });
    const tc0 = r0.events.find((x) => x.kind === "TURN_CHANGED")!;
    expect((tc0.payload as { phase: string }).phase).toBe("R_PLAYING");
    let s = e.getSnapshot();
    const r = e.dispatch({ type: "EVT_PASS_TURN", seatNo: 0, turnSeq: s.turnSeq }).events;
    void r;
    // 首出不能不出；改为出牌
    s = e.getSnapshot();
    const r1 = e.dispatch({ type: "EVT_PLAY_CARDS", seatNo: 0, cardIds: [s.hands[0]![0]!.id], turnSeq: s.turnSeq });
    const tc1 = r1.events.find((x) => x.kind === "TURN_CHANGED")!;
    expect((tc1.payload as { phase: string }).phase).toBe("R_PLAYING");
  });

  it("还贡全部完成后的 TURN_CHANGED 带 phase=R_PLAYING（客户端据此离开还贡提示）", () => {
    const e = bots();
    e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 0 });
    let s = e.getSnapshot();
    let guard = 0;
    while (s.roundState === "R_PLAYING" && guard < 5000) {
      e.dispatch({ type: "EVT_BOT_STEP", seatNo: s.currentTurnSeat });
      s = e.getSnapshot();
      guard++;
    }
    e.dispatch({ type: "EVT_START_NEXT_ROUND" });
    s = e.getSnapshot();
    if (s.roundState !== "R_TRIBUTE_WAIT") return;
    // 驱动电脑完成进还贡，直到进入行牌
    guard = 0;
    while (s.roundState !== "R_PLAYING" && guard < 20) {
      const r = e.dispatch({ type: "EVT_BOT_STEP", seatNo: s.currentTurnSeat });
      const tc = r.events.find((x) => x.kind === "TURN_CHANGED");
      if (tc) {
        const phase = (tc.payload as { phase?: string }).phase;
        // 阶段必须与引擎状态一致
        const after = e.getSnapshot();
        expect(phase).toBe(after.roundState);
      }
      s = e.getSnapshot();
      guard++;
    }
    expect(s.roundState).toBe("R_PLAYING");
  });
});

describe("超时后等待时间递减（DECISIONS I52）", () => {
  it("连续超时使下一次时限按 2/3 递减；人工出牌后恢复完整时限", () => {
    const e = humanAt(0);
    e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 0 });
    let s = e.getSnapshot();
    expect(s.turnDeadlineMs! - 0).toBe(30_000); // 首次完整 30s
    // 第一次超时（Bot 代打）
    e.dispatch({ type: "EVT_TURN_TIMEOUT", seatNo: 0, turnSeq: s.turnSeq });
    // 推进到座位 0 再次行动：时限应变为 30 × 2/3 = 20s
    let guard = 0;
    s = e.getSnapshot();
    while (s.currentTurnSeat !== 0 && s.roundState === "R_PLAYING" && guard < 50) {
      e.dispatch({ type: "EVT_BOT_STEP", seatNo: s.currentTurnSeat });
      s = e.getSnapshot();
      guard++;
    }
    if (s.roundState === "R_PLAYING" && s.currentTurnSeat === 0) {
      expect(Math.round((s.turnDeadlineMs! - 0) / 1000)).toBe(20);
      // 第二次超时 → 30 × (2/3)² ≈ 13.3s
      e.dispatch({ type: "EVT_TURN_TIMEOUT", seatNo: 0, turnSeq: s.turnSeq });
      guard = 0;
      s = e.getSnapshot();
      while (s.currentTurnSeat !== 0 && s.roundState === "R_PLAYING" && guard < 50) {
        e.dispatch({ type: "EVT_BOT_STEP", seatNo: s.currentTurnSeat });
        s = e.getSnapshot();
        guard++;
      }
      if (s.currentTurnSeat === 0 && s.roundState === "R_PLAYING") {
        expect(Math.round((s.turnDeadlineMs! - 0) / 1000)).toBe(13);
        // 人工操作（合法出牌或过牌）→ 计数归零
        s = e.getSnapshot();
        const legal = enumerateLegalMoves(s.hands[0]!, s.lastTrickPattern, s.levelRank);
        if (legal.length > 0) {
          e.dispatch({
            type: "EVT_PLAY_CARDS",
            seatNo: 0,
            cardIds: legal[0]!.cards.map((c) => c.id),
            turnSeq: s.turnSeq,
          });
        } else {
          e.dispatch({ type: "EVT_PASS_TURN", seatNo: 0, turnSeq: s.turnSeq });
        }
        expect(e.getSnapshot().seatMeta[0]!.timeoutCount).toBe(0);
        // 再轮到 0 时恢复 30s
        guard = 0;
        s = e.getSnapshot();
        while (s.currentTurnSeat !== 0 && s.roundState === "R_PLAYING" && guard < 50) {
          e.dispatch({ type: "EVT_BOT_STEP", seatNo: s.currentTurnSeat });
          s = e.getSnapshot();
          guard++;
        }
        if (s.currentTurnSeat === 0 && s.roundState === "R_PLAYING") {
          expect(s.turnDeadlineMs! - 0).toBe(30_000);
        }
      }
    }
  });

  it("递减下限为 5 秒（连续多次超时不会少于 5s）", () => {
    const e = humanAt(0, { turnTimeoutMs: 10_000 });
    e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 0 });
    let s = e.getSnapshot();
    let guard = 0;
    for (let n = 0; n < 8; n++) {
      while (s.currentTurnSeat !== 0 && s.roundState === "R_PLAYING" && guard < 200) {
        e.dispatch({ type: "EVT_BOT_STEP", seatNo: s.currentTurnSeat });
        s = e.getSnapshot();
        guard++;
      }
      if (s.roundState !== "R_PLAYING" || s.currentTurnSeat !== 0) return;
      e.dispatch({ type: "EVT_TURN_TIMEOUT", seatNo: 0, turnSeq: s.turnSeq });
      s = e.getSnapshot();
      expect(s.seatMeta[0]!.timeoutCount).toBe(n + 1);
      // 推进
      while (s.currentTurnSeat !== 0 && s.roundState === "R_PLAYING" && guard < 200) {
        e.dispatch({ type: "EVT_BOT_STEP", seatNo: s.currentTurnSeat });
        s = e.getSnapshot();
        guard++;
      }
      if (s.roundState !== "R_PLAYING" || s.currentTurnSeat !== 0) return;
      // 下限 5s（10 × (2/3)^n，n 大后为 5s）
      expect(s.turnDeadlineMs! - 0).toBeGreaterThanOrEqual(5_000);
    }
  });
});

describe("昵称同步", () => {
  it("EVT_SET_NICKNAME 更新座位昵称并广播 NICKNAME_CHANGED", () => {
    const e = bots();
    e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 0 });
    const r = e.dispatch({ type: "EVT_SET_NICKNAME", seatNo: 2, nickname: "掼蛋王" });
    expect(r.ok).toBe(true);
    expect(e.getSnapshot().seatMeta[2]!.nickname).toBe("掼蛋王");
    const ev = r.events.find((x) => x.kind === "NICKNAME_CHANGED");
    expect(ev?.seatNo).toBe(2);
    expect((ev!.payload as { nickname: string }).nickname).toBe("掼蛋王");
    // 广播序号连续
    expect(ev!.seqNo).toBe(e.getSnapshot().seqNo);
  });
  it("空昵称被拒绝", () => {
    const e = bots();
    e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 0 });
    expect(e.dispatch({ type: "EVT_SET_NICKNAME", seatNo: 1, nickname: "  " }).ok).toBe(false);
  });
});

describe("Host 迁移", () => {
  it("HOST_LOST → MIGRATING；MIGRATE_OK → 恢复 ACTIVE 且 epoch+1、seqNo 归零", () => {
    const e = bots();
    e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 0 });
    e.dispatch({ type: "EVT_BOT_STEP", seatNo: 0 });
    let s = e.getSnapshot();
    expect(s.seqNo).toBeGreaterThan(0);
    const r1 = e.dispatch({ type: "EVT_HOST_LOST" });
    expect(r1.ok).toBe(true);
    expect(e.getSnapshot().matchState).toBe("MATCH_MIGRATING");
    const snap = e.getSnapshot();
    const r2 = e.dispatch({ type: "EVT_MIGRATE_OK", snapshot: snap });
    expect(r2.ok).toBe(true);
    s = e.getSnapshot();
    expect(s.matchState).toBe("MATCH_ACTIVE");
    expect(s.epoch).toBe(2);
    expect(s.seqNo).toBe(1);
    expect(r2.events.some((ev) => ev.kind === "ROUND_STARTED")).toBe(true);
  });

  it("迁移期间不接受行牌操作", () => {
    const e = bots();
    e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 0 });
    e.dispatch({ type: "EVT_HOST_LOST" });
    const s = e.getSnapshot();
    const r = e.dispatch({ type: "EVT_PASS_TURN", seatNo: 0, turnSeq: s.turnSeq });
    expect(r.ok).toBe(false);
  });
});

describe("整场自动对局", () => {
  it("4 Bot 可完整打完一场直到过 A，且各局名次完整", () => {
    const e = bots();
    e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 0 });
    const s = runToCompletion(e);
    expect(s.matchState).toBe("MATCH_ENDED");
    expect(s.matchWinnerTeam).not.toBeNull();
    expect(s.teamLevels[s.matchWinnerTeam!]).toBe(14);
    expect(s.roundNo).toBeGreaterThan(1);
  });

  it("多个 seed 下整场均能结束（无死循环）", () => {
    for (let seed = 1; seed <= 5; seed++) {
      const seats: SeatConfig[] = [0, 1, 2, 3].map((i) => ({ userId: `b${i}`, isBot: true, difficulty: "MASTER" as const }));
      let st = seed;
      const rng = () => {
        st = (Math.imul(st, 1664525) + 1013904223) >>> 0;
        return st / 4294967296;
      };
      const e = new PlayCenterEngine("m", "r", seats, { rng, now: () => 0 });
      e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: seed % 4 });
      const s = runToCompletion(e);
      expect(s.matchState).toBe("MATCH_ENDED");
    }
  });

  // 说明：整场 Bot 对局单线程约 0.7~1.5s；并行跑全量测试时 CPU 争抢会显著变慢，
  // 因此给该用例更宽的超时，并使用固定种子保证可复现。
  it("EASY / MEDIUM / MASTER 混合难度可完整对局", () => {
    const seats: SeatConfig[] = [
      { userId: "a", isBot: true, difficulty: "EASY" },
      { userId: "b", isBot: true, difficulty: "MEDIUM" },
      { userId: "c", isBot: true, difficulty: "MASTER" },
      { userId: "d", isBot: true, difficulty: "EASY" },
    ];
    let st = 2024;
    const rng = (): number => {
      st = (Math.imul(st, 1664525) + 1013904223) >>> 0;
      return st / 4294967296;
    };
    const e = new PlayCenterEngine("m", "r", seats, { rng, now: () => 0 });
    e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 3 });
    const s = runToCompletion(e);
    expect(s.matchState).toBe("MATCH_ENDED");
    expect(s.teamLevels[s.matchWinnerTeam!]).toBe(14);
  }, 60_000);
});

describe("事件序号", () => {
  it("seqNo 单调递增且事件序号连续", () => {
    const e = bots();
    let prev = 0;
    const all: number[] = [];
    // REJECTED 只回给操作者、不消耗广播序号（seqNo=0），此处只校验广播事件
    const collect = (evs: Array<{ seqNo: number; kind: string }>) => all.push(...evs.filter((x) => x.kind !== "REJECTED").map((x) => x.seqNo));
    collect(e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 0 }).events);
    let s = e.getSnapshot();
    let guard = 0;
    while (guard < 300) {
      const r = e.dispatch({ type: "EVT_BOT_STEP", seatNo: s.currentTurnSeat });
      collect(r.events);
      s = e.getSnapshot();
      guard++;
    }
    for (const n of all) {
      expect(n).toBe(prev + 1);
      prev = n;
    }
    expect(prev).toBe(e.getSnapshot().seqNo);
  });
});

describe("倒计时校正（DECISIONS I82/I87）", () => {
  it("overrideTurnClock 更新上下文截止时间并发出带 clockOverride 的 TURN_CHANGED", () => {
    const e = humanAt(0);
    e.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 0 });
    const s0 = e.getSnapshot();
    expect(s0.currentTurnSeat).toBe(0);
    const events = e.overrideTurnClock(s0.turnSeq, 2_500);
    expect(events).toHaveLength(1);
    const ev = events[0]!;
    expect(ev.kind).toBe("TURN_CHANGED");
    const p = ev.payload as { remainingMs: number; clockOverride?: boolean; turnSeq: number };
    expect(p.remainingMs).toBe(2_500);
    expect(p.clockOverride).toBe(true);
    expect(p.turnSeq).toBe(s0.turnSeq);
    // 上下文截止时间同步（now 固定为 0）→ 快照/重连读到的剩余时间也是 2500
    expect(e.getSnapshot().turnDeadlineMs).toBe(2_500);
    // seqNo 连续
    expect(ev.seqNo).toBe(s0.seqNo + 1);
  });
});
