import { describe, expect, it } from "vitest";
import { RoomRunner, EventLog, ReplayRecorder, buildViewSnapshot } from "../src/index.js";
import type { RoomTransport } from "../src/index.js";
import type { Envelope, EventBatchDto, MsgType, ViewSnapshot } from "@guandan/protocol";
import { MsgType as MT } from "@guandan/protocol";
import type { GameEvent } from "@guandan/play-center-core";

/** 假时钟调度器 */
class FakeClock {
  public now = 1_000_000;
  private seq = 0;
  private readonly tasks = new Map<number, { at: number; cb: () => void }>();
  public setTimeout = (cb: () => void, ms: number): unknown => {
    const id = ++this.seq;
    this.tasks.set(id, { at: this.now + ms, cb });
    return id;
  };
  public clearTimeout = (h: unknown): void => {
    this.tasks.delete(h as number);
  };
  public advance(ms: number): void {
    const target = this.now + ms;
    // 执行所有到期任务（按时间排序）
    for (;;) {
      const due = [...this.tasks.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at);
      if (due.length === 0) break;
      const [id, t] = due[0]!;
      this.now = t.at;
      this.tasks.delete(id);
      t.cb();
    }
    this.now = target;
  }
}

class MemoryTransport implements RoomTransport {
  public sent: Array<{ seatNo: number; msgType: MsgType; payload: unknown; seqNo?: number }> = [];
  public sendToSeat(seatNo: number, msgType: MsgType, payload: unknown, seqNo?: number): void {
    this.sent.push({ seatNo, msgType, payload, seqNo });
  }
  public toSeat(seatNo: number, msgType?: MsgType) {
    return this.sent.filter((m) => m.seatNo === seatNo && (!msgType || m.msgType === msgType));
  }
  public batchesTo(seatNo: number): EventBatchDto[] {
    return this.toSeat(seatNo, MT.PC_EVENT_BATCH).map((m) => m.payload as EventBatchDto);
  }
  public reset(): void {
    this.sent = [];
  }
}

const seats = (humanSeats: number[]) =>
  [0, 1, 2, 3].map((i) =>
    humanSeats.includes(i)
      ? { userId: `p${i}`, nickname: `玩家${i}`, isBot: false }
      : { userId: `bot${i}`, nickname: `电脑${i}`, isBot: true, difficulty: "MEDIUM" as const },
  );

function makeRunner(humanSeats = [0], opts: { botDelay?: [number, number]; now?: () => number } = {}) {
  const clock = new FakeClock();
  const transport = new MemoryTransport();
  let ended: unknown = null;
  const runner = new RoomRunner(transport, {
    matchId: "MT_1",
    roomId: "RM_1",
    roomKind: "FRIEND",
    seats: seats(humanSeats),
    botDelayMs: opts.botDelay ?? [0, 0],
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
    now: () => clock.now,
    onMatchEnded: (s) => {
      ended = s;
    },
  });
  return { runner, transport, clock, getEnded: () => ended };
}

describe("RoomRunner 生命周期", () => {
  it("start 后全员收到 ROUND_STARTED / DEAL_DONE / TURN_CHANGED 增量事件", () => {
    const { runner, transport } = makeRunner([0, 1, 2, 3]);
    runner.start(0);
    expect(runner.engine.matchState).toBe("MATCH_ACTIVE");
    for (const s of [0, 1, 2, 3]) {
      const batches = transport.batchesTo(s);
      expect(batches.length).toBeGreaterThan(0);
      const kinds = batches.flatMap((b) => b.events.map((e) => e.kind));
      expect(kinds).toContain("ROUND_STARTED");
      expect(kinds).toContain("DEAL_DONE");
      expect(kinds).toContain("TURN_CHANGED");
    }
  });

  it("Bot 座位在延迟后自动行动（拟人化延迟可配置）", () => {
    const { runner, transport, clock } = makeRunner([], { botDelay: [800, 2200] });
    runner.start(0); // 全员 Bot；座位 0 先出
    expect(runner.engine.getContext().hands[0]!.length).toBe(27);
    clock.advance(799); // 最小延迟 800ms 之前不行动
    expect(runner.engine.getContext().hands[0]!.length).toBe(27);
    clock.advance(1401); // 到 2200ms 时首个 Bot 必已行动
    expect(runner.engine.getContext().hands[0]!.length).toBeLessThan(27);
    // 再推进两个最大延迟：第二个 Bot 也必已行动
    clock.advance(4400);
    const kinds = transport.batchesTo(1).flatMap((b) => b.events.map((e) => e.kind));
    expect(kinds.filter((k) => k === "PLAYED" || k === "PASSED").length).toBeGreaterThanOrEqual(2);
    expect(runner.engine.getContext().hands[0]!.length).toBeLessThan(27);
  });

  it("真人回合超时后由 Bot 代打并推进", () => {
    const { runner, transport, clock } = makeRunner([0, 1, 2, 3]);
    runner.start(0);
    transport.reset();
    const timeout = runner.engine.getRuleConfig().turnTimeoutMs;
    clock.advance(timeout + 1);
    const kinds = transport.batchesTo(0).flatMap((b) => b.events.map((e) => e.kind));
    expect(kinds).toContain("TIMEOUT");
    expect(kinds.some((k) => k === "PLAYED" || k === "PASSED")).toBe(true);
    expect(runner.engine.getContext().hands[0]!.length).toBeLessThan(27);
    expect(runner.engine.getContext().currentTurnSeat).toBe(1);
  });

  it("真人连续超时：每次只由 Bot 代打本手，不进入托管（默认）", () => {
    const { runner, clock } = makeRunner([0, 1, 2, 3]);
    runner.start(0);
    const timeout = runner.engine.getRuleConfig().turnTimeoutMs;
    clock.advance(timeout + 1);
    expect(runner.engine.getContext().seatMeta[0]!.timeoutCount).toBe(1);
    expect(runner.engine.getContext().seatMeta[0]!.isHostage).toBe(false);
    for (let i = 0; i < 3; i++) clock.advance(timeout + 1);
    expect(runner.engine.getContext().currentTurnSeat).toBe(0);
    clock.advance(timeout + 1);
    expect(runner.engine.getContext().seatMeta[0]!.timeoutCount).toBe(2);
    expect(runner.engine.getContext().seatMeta[0]!.isHostage).toBe(false);
    // 玩家仍可正常手动出牌（未被托管）
    const turnSeq = runner.engine.getContext().turnSeq;
    runner.handleRequest(0, MT.PC_PLAY_CARDS_REQ, { isPass: true, cardIds: [], turnSeq }, "manual-after-timeouts");
    expect(runner.engine.getContext().currentTurnSeat).toBe(1);
  });

  it("1 真人 + 3 Bot 可完整打完整场，触发 onMatchEnded 并生成录像", () => {
    const { runner, clock, getEnded } = makeRunner([0], { botDelay: [0, 0] });
    runner.start(0);
    const timeout = runner.engine.getRuleConfig().turnTimeoutMs;
    let guard = 0;
    while (!runner.isEnded && guard < 2000) {
      const ctx = runner.engine.getContext();
      if (ctx.roundState === "R_ROUND_OVER") {
        runner.handleRequest(0, MT.PC_START_NEXT_ROUND_REQ, {}, `next-${guard}`);
      } else {
        // 真人也托管，让 Bot 代打，快速跑完
        runner.handleRequest(0, MT.PC_HOSTAGE_TOGGLE_REQ, { enable: true }, `h-${guard}`);
        clock.advance(timeout + 1);
      }
      guard++;
    }
    expect(runner.isEnded).toBe(true);
    expect(getEnded()).not.toBeNull();
    const summary = getEnded() as { winnerTeam: number; replay: { actions: unknown[]; rounds: unknown[]; replayCode: string } };
    expect(summary.replay.actions.length).toBeGreaterThan(0);
    expect(summary.replay.rounds.length).toBeGreaterThan(1);
    expect(summary.replay.replayCode).toMatch(/^[A-Z2-9]{6}$/);
  });
});

describe("RoomRunner 玩家操作", () => {
  it("出牌请求：成功后广播 PLAYED；座位号以票据为准", () => {
    const { runner, transport } = makeRunner([0, 1, 2, 3]);
    runner.start(0);
    transport.reset();
    const ctx = runner.engine.getContext();
    const card = ctx.hands[0]![0]!;
    runner.handleRequest(0, MT.PC_PLAY_CARDS_REQ, { isPass: false, cardIds: [card.id], turnSeq: ctx.turnSeq }, "m1");
    const played = transport.batchesTo(3).flatMap((b) => b.events).find((e) => e.kind === "PLAYED");
    expect(played?.seatNo).toBe(0);
    expect(runner.engine.getContext().hands[0]!.length).toBe(26);
  });

  it("非法操作只向操作者返回 PC_ERROR_NOTIFY，不广播 REJECTED", () => {
    const { runner, transport } = makeRunner([0, 1, 2, 3]);
    runner.start(0);
    transport.reset();
    const ctx = runner.engine.getContext();
    // 非当前回合座位出牌
    runner.handleRequest(1, MT.PC_PLAY_CARDS_REQ, { isPass: false, cardIds: [ctx.hands[1]![0]!.id], turnSeq: ctx.turnSeq }, "m2");
    const err = transport.toSeat(1, MT.PC_ERROR_NOTIFY);
    expect(err).toHaveLength(1);
    expect((err[0]!.payload as { code: string }).code).toBe("NOT_YOUR_TURN");
    // 其他座位不应收到 REJECTED
    for (const s of [0, 2, 3]) {
      expect(transport.batchesTo(s).flatMap((b) => b.events).some((e) => e.kind === "REJECTED")).toBe(false);
    }
  });

  it("过期 turnSeq 返回 STALE_TURN 且携带 currentTurnSeq", () => {
    const { runner, transport } = makeRunner([0, 1, 2, 3]);
    runner.start(0);
    transport.reset();
    const ctx = runner.engine.getContext();
    runner.handleRequest(0, MT.PC_PLAY_CARDS_REQ, { isPass: false, cardIds: [ctx.hands[0]![0]!.id], turnSeq: ctx.turnSeq + 5 }, "m3");
    const err = transport.toSeat(0, MT.PC_ERROR_NOTIFY)[0]!.payload as { code: string; currentTurnSeq?: number };
    expect(err.code).toBe("STALE_TURN");
    expect(err.currentTurnSeq).toBe(ctx.turnSeq);
  });

  it("相同 msgId 的重复请求只处理一次（幂等）", () => {
    const { runner, transport } = makeRunner([0, 1, 2, 3]);
    runner.start(0);
    transport.reset();
    const ctx = runner.engine.getContext();
    const card = ctx.hands[0]![0]!;
    const p = { isPass: false, cardIds: [card.id], turnSeq: ctx.turnSeq };
    runner.handleRequest(0, MT.PC_PLAY_CARDS_REQ, p, "dup");
    runner.handleRequest(0, MT.PC_PLAY_CARDS_REQ, p, "dup");
    expect(runner.engine.getContext().hands[0]!.length).toBe(26);
    expect(transport.toSeat(0, MT.PC_ERROR_NOTIFY)).toHaveLength(0);
  });

  it("托管切换成功后广播 HOSTAGE_CHANGED", () => {
    const { runner, transport } = makeRunner([0, 1, 2, 3]);
    runner.start(0);
    transport.reset();
    runner.handleRequest(0, MT.PC_HOSTAGE_TOGGLE_REQ, { enable: true }, "t1");
    expect(runner.engine.getContext().seatMeta[0]!.isHostage).toBe(true);
    expect(transport.batchesTo(2).flatMap((b) => b.events).some((e) => e.kind === "HOSTAGE_CHANGED")).toBe(true);
  });

  it("提示接口返回候选牌组合", () => {
    const { runner, transport } = makeRunner([0, 1, 2, 3]);
    runner.start(0);
    transport.reset();
    runner.handleRequest(0, MT.PC_HINT_REQ, {}, "hint");
    const resp = transport.toSeat(0, MT.PC_HINT_RESP)[0]!.payload as { ok: boolean; candidates: number[][] };
    expect(resp.ok).toBe(true);
    expect(resp.candidates.length).toBeGreaterThan(0);
    const handIds = new Set(runner.engine.getContext().hands[0]!.map((c) => c.id));
    for (const cand of resp.candidates) for (const id of cand) expect(handIds.has(id)).toBe(true);
  });

  it("对局结束后忽略行牌请求", () => {
    const { runner, transport } = makeRunner([0]);
    runner.start(0);
    runner.forceEnd();
    transport.reset();
    runner.handleRequest(0, MT.PC_HINT_REQ, {}, "after-end");
    expect(transport.sent).toHaveLength(0);
  });
});

describe("RoomRunner 托管状态机（DECISIONS I41）", () => {
  it("开启托管且正轮到我 → 立即由 Bot 出牌，无需等待倒计时", () => {
    const { runner, clock } = makeRunner([0, 1, 2, 3]);
    runner.start(0); // 座位 0（真人）先出
    expect(runner.engine.getContext().hands[0]!.length).toBe(27);
    runner.handleRequest(0, MT.PC_HOSTAGE_TOGGLE_REQ, { enable: true }, "h1");
    expect(runner.engine.getContext().seatMeta[0]!.isHostage).toBe(true);
    // 不推进任何时间（假时钟），仅执行 0ms 定时器。
    // Bot 可能出单张也可能出多张的牌型（对子/顺子/炸弹…），因此只断言“出了一手牌且轮次推进”
    clock.advance(0);
    expect(runner.engine.getContext().hands[0]!.length).toBeLessThan(27);
    expect(runner.engine.getContext().lastTrickWinnerSeat).toBe(0);
    expect(runner.engine.getContext().currentTurnSeat).toBe(1);
  });

  it("取消托管后，已调度的 Bot 定时器不会再替玩家出牌", () => {
    const { runner, clock } = makeRunner([0, 1, 2, 3]);
    runner.start(0);
    const timeout = runner.engine.getRuleConfig().turnTimeoutMs;
    // 座位 1（真人）开启托管：Bot 会在 0ms 后替他出牌；此处先让 0 出牌轮到 1
    runner.handleRequest(0, MT.PC_PLAY_CARDS_REQ, { isPass: false, cardIds: [runner.engine.getContext().hands[0]![0]!.id], turnSeq: runner.engine.getContext().turnSeq }, "p0");
    expect(runner.engine.getContext().currentTurnSeat).toBe(1);
    runner.handleRequest(1, MT.PC_HOSTAGE_TOGGLE_REQ, { enable: true }, "h-on");
    // 立刻取消托管（在 0ms 定时器执行之前）
    runner.handleRequest(1, MT.PC_HOSTAGE_TOGGLE_REQ, { enable: false }, "h-off");
    expect(runner.engine.getContext().seatMeta[1]!.isHostage).toBe(false);
    clock.advance(0);
    // Bot 没有替座位 1 出牌
    expect(runner.engine.getContext().hands[1]!.length).toBe(27);
    expect(runner.engine.getContext().currentTurnSeat).toBe(1);
    // 之后由真人自己出牌
    const before = runner.engine.getContext().turnSeq;
    runner.handleRequest(1, MT.PC_PLAY_CARDS_REQ, { isPass: true, cardIds: [], turnSeq: before }, "p1");
    expect(runner.engine.getContext().currentTurnSeat).toBe(2);
  });

  it("取消托管后保留原倒计时剩余时间（不重置）", () => {
    const { runner, clock } = makeRunner([0, 1, 2, 3]);
    runner.start(0);
    const timeout = runner.engine.getRuleConfig().turnTimeoutMs;
    clock.advance(5000);
    runner.handleRequest(0, MT.PC_HOSTAGE_TOGGLE_REQ, { enable: true }, "on");
    // 开启托管后 Bot 立即出牌，座位 0 不再是当前回合 —— 用下一个真人回合验证
    clock.advance(0);
    expect(runner.engine.getContext().currentTurnSeat).toBe(1);
    const deadline = runner.engine.getContext().turnDeadlineMs!;
    clock.advance(3000);
    runner.handleRequest(1, MT.PC_HOSTAGE_TOGGLE_REQ, { enable: true }, "on1");
    runner.handleRequest(1, MT.PC_HOSTAGE_TOGGLE_REQ, { enable: false }, "off1");
    // 截止时间未变
    expect(runner.engine.getContext().turnDeadlineMs).toBe(deadline);
    // 推进到原截止时间后仍会触发超时代打
    clock.advance(timeout);
    expect(runner.engine.getContext().seatMeta[1]!.timeoutCount).toBe(1);
  });

  it("托管中玩家自己发送的出牌请求不产生任何效果（由 Bot 全权代理）", () => {
    const { runner, clock, transport } = makeRunner([0, 1, 2, 3]);
    runner.start(0);
    runner.handleRequest(0, MT.PC_HOSTAGE_TOGGLE_REQ, { enable: true }, "on");
    clock.advance(0); // Bot 立即替座位 0 出牌，轮到 1
    expect(runner.engine.getContext().currentTurnSeat).toBe(1);
    // 座位 0 此刻不在出牌回合，且处于托管：他的请求被拒绝/忽略，手牌不变
    const handBefore = runner.engine.getContext().hands[0]!.length;
    const seqBefore = runner.engine.lastSeqNo;
    transport.reset();
    runner.handleRequest(0, MT.PC_PLAY_CARDS_REQ, { isPass: true, cardIds: [], turnSeq: runner.engine.getContext().turnSeq }, "by-hostage-player");
    expect(runner.engine.getContext().hands[0]!.length).toBe(handBefore);
    // 只有发给操作者的错误通知，没有任何对局事件广播
    expect(transport.toSeat(0, MT.PC_ERROR_NOTIFY)).toHaveLength(1);
    expect(transport.toSeat(1, MT.PC_EVENT_BATCH)).toHaveLength(0);
    expect(runner.engine.lastSeqNo).toBe(seqBefore);
  });
});

describe("RoomRunner 追帧与快照", () => {
  it("joinSession 返回脱敏快照：只含本家手牌", () => {
    const { runner } = makeRunner([0, 1, 2, 3]);
    runner.start(0);
    const { snapshot } = runner.joinSession(1);
    expect(snapshot.viewerSeat).toBe(1);
    expect(snapshot.myHand).toHaveLength(27);
    expect(snapshot.players.every((p) => !("hand" in p))).toBe(true);
    expect(snapshot.players.map((p) => p.remainingCount)).toEqual([27, 27, 27, 27]);
    const json = JSON.stringify(snapshot);
    // 其他玩家的手牌 id 不应出现在快文中（除了已出牌，此时未出牌）
    const allIdsInSnapshot = new Set<number>();
    const walk = (v: unknown): void => {
      if (Array.isArray(v)) return v.forEach(walk);
      if (v && typeof v === "object") {
        const o = v as Record<string, unknown>;
        if (typeof o.id === "number" && typeof o.suit === "number") allIdsInSnapshot.add(o.id);
        Object.values(o).forEach(walk);
      }
    };
    walk(snapshot);
    for (const s of [0, 2, 3]) {
      for (const c of runner.engine.getContext().hands[s]!) expect(allIdsInSnapshot.has(c.id)).toBe(false);
    }
  });

  it("同纪元重连：补发缺失的增量事件", () => {
    const { runner, transport } = makeRunner([0, 1, 2, 3]);
    runner.start(0);
    const seq0 = runner.engine.lastSeqNo;
    const ctx = runner.engine.getContext();
    runner.handleRequest(0, MT.PC_PLAY_CARDS_REQ, { isPass: false, cardIds: [ctx.hands[0]![0]!.id], turnSeq: ctx.turnSeq }, "x");
    const { snapshot, replayed } = runner.joinSession(0, 1, seq0);
    expect(snapshot.lastSeqNo).toBe(runner.engine.lastSeqNo);
    expect(replayed.length).toBeGreaterThan(0);
    expect(replayed[0]!.seqNo).toBe(seq0 + 1);
    expect(replayed.every((e) => e.kind !== "REJECTED")).toBe(true);
  });

  it("纪元不同：不补发，只下发快照", () => {
    const { runner } = makeRunner([0, 1, 2, 3]);
    runner.start(0);
    const { replayed } = runner.joinSession(0, 0, 0);
    expect(replayed).toEqual([]);
  });

  it("缺口补发 handleGap；超出窗口则下发快照", () => {
    const { runner, transport } = makeRunner([0, 1, 2, 3]);
    runner.start(0);
    transport.reset();
    const ctx = runner.engine.getContext();
    runner.handleRequest(0, MT.PC_PLAY_CARDS_REQ, { isPass: false, cardIds: [ctx.hands[0]![0]!.id], turnSeq: ctx.turnSeq }, "g");
    const latest = runner.engine.lastSeqNo;
    transport.reset();
    runner.handleGap(1, 0, latest);
    expect(transport.toSeat(1, MT.PC_EVENT_BATCH)).toHaveLength(1);
    const batch = transport.toSeat(1, MT.PC_EVENT_BATCH)[0]!.payload as EventBatchDto;
    expect(batch.fromSeq).toBe(1);
    expect(batch.toSeq).toBe(latest);
    // 超出窗口
    transport.reset();
    runner.handleGap(1, -5000, latest);
    expect(transport.toSeat(1, MT.PC_GAME_SNAPSHOT)).toHaveLength(1);
  });

  it("PC_EVENT_GAP_REQ / PC_RESYNC_REQ 请求被正确处理", () => {
    const { runner, transport } = makeRunner([0, 1, 2, 3]);
    runner.start(0);
    transport.reset();
    runner.handleRequest(2, MT.PC_EVENT_GAP_REQ, { fromSeq: 0, toSeq: 3 }, "gap");
    expect(transport.toSeat(2, MT.PC_EVENT_BATCH)).toHaveLength(1);
    transport.reset();
    runner.handleRequest(2, MT.PC_RESYNC_REQ, { lastSeq: 0 }, "resync");
    expect(transport.toSeat(2, MT.PC_GAME_SNAPSHOT)).toHaveLength(1);
  });
});

describe("EventLog", () => {
  const ev = (seqNo: number): GameEvent => ({ seqNo, kind: "PLAYED" });
  it("追加、区间查询、窗口淘汰", () => {
    const log = new EventLog(1, 5);
    for (let i = 1; i <= 7; i++) log.append(ev(i));
    expect(log.latestSeqNo).toBe(7);
    expect(log.oldestSeqNo).toBe(3);
    expect(log.range(2, 5)!.map((e) => e.seqNo)).toEqual([3, 4, 5]);
    expect(log.range(1, 5)).toBeNull(); // 1 < oldest-1
    expect(log.since(5)!.map((e) => e.seqNo)).toEqual([6, 7]);
    expect(log.since(7)).toEqual([]);
    log.reset(2);
    expect(log.size).toBe(0);
    expect(log.epoch).toBe(2);
  });
});

describe("ReplayRecorder", () => {
  it("记录出牌、过牌、进还贡与结算流水", () => {
    const rec = new ReplayRecorder("MT_x", "RANKED", [
      { userId: "a", nickname: "A", seatNo: 0, team: 0, isBot: false },
      { userId: "b", nickname: "B", seatNo: 1, team: 1, isBot: true },
    ]);
    rec.recordEvent({ seqNo: 1, kind: "PLAYED", seatNo: 0, payload: { cards: [{ id: 1, suit: 3, rank: 7, weight: 7, isWild: false }, { id: 2, suit: 1, rank: 7, weight: 7, isWild: false }], pattern: { type: "PAIR" } } } as GameEvent, 1);
    rec.recordEvent({ seqNo: 2, kind: "PASSED", seatNo: 1 } as GameEvent, 1);
    rec.recordEvent({ seqNo: 3, kind: "TRIBUTE_SUBMITTED", seatNo: 1, payload: { cardId: 9 } } as GameEvent, 2);
    rec.recordEvent({ seqNo: 4, kind: "RETURN_SUBMITTED", seatNo: 0, payload: { cardId: 8 } } as GameEvent, 2);
    rec.recordEvent({ seqNo: 5, kind: "ROUND_SETTLED", payload: { roundNo: 2, levelRank: 3, finishedOrder: [0, 2, 1, 3], winTeam: 0, resultType: "DOUBLE_DOWN", levelGain: 3, passedA: false } } as GameEvent, 2);
    const rec2 = rec.finalize(123, 0, [5, 2], 42);
    expect(rec2.actions).toEqual([
      { roundNo: 1, seq: 1, type: "PLAY", seatNo: 0, cardIds: [1, 2], cards: [{ id: 1, suit: 3, rank: 7, weight: 7, isWild: false }, { id: 2, suit: 1, rank: 7, weight: 7, isWild: false }], patternType: "PAIR" },
      { roundNo: 1, seq: 2, type: "PASS", seatNo: 1, cardIds: [] },
      { roundNo: 2, seq: 3, type: "TRIBUTE", seatNo: 1, cardIds: [9] },
      { roundNo: 2, seq: 4, type: "RETURN_TRIBUTE", seatNo: 0, cardIds: [8] },
    ]);
    expect(rec2.rounds).toHaveLength(1);
    expect(rec2.replayCode).toMatch(/^[A-Z2-9]{6}$/);
    expect(rec2.seed).toBe(42);
  });
});

describe("buildViewSnapshot 脱敏", () => {
  it("进贡阶段：只有贡方视角能看到合法贡牌", () => {
    const { runner } = makeRunner([0, 1, 2, 3]);
    runner.start(0);
    // 跑完第一局进入第二局（真人全部托管以加速）
    const ctx = runner.engine.getContext();
    for (const s of [0, 1, 2, 3]) runner.engine.dispatch({ type: "EVT_TOGGLE_HOSTAGE", seatNo: s, enable: true });
    let snap = runner.engine.getSnapshot();
    let guard = 0;
    while (snap.roundState !== "R_ROUND_OVER" && guard < 5000) {
      runner.engine.dispatch({ type: "EVT_BOT_STEP", seatNo: snap.currentTurnSeat });
      snap = runner.engine.getSnapshot();
      guard++;
    }
    runner.engine.dispatch({ type: "EVT_START_NEXT_ROUND" });
    snap = runner.engine.getSnapshot();
    if (snap.tributeMode === "SINGLE" || snap.tributeMode === "DOUBLE") {
      const giver = snap.tributeTasks[0]!.fromSeat;
      const other = [0, 1, 2, 3].find((s) => !snap.tributeTasks.some((t) => t.fromSeat === s))!;
      const g = buildViewSnapshot(snap, giver, runner.engine.getRuleConfig());
      const o = buildViewSnapshot(snap, other, runner.engine.getRuleConfig());
      expect(g.roundState.tribute.eligibleTributeIds.length).toBeGreaterThan(0);
      expect(o.roundState.tribute.eligibleTributeIds).toEqual([]);
      expect(g.roundState.tribute.pendingGivers).toContain(giver);
    }
    void ctx;
  });
});

describe("Bot 回合倒计时同步（DECISIONS I82/I87）", () => {
  it("Bot 回合倒计时读数=拟人化延迟；快照剩余时间一致；事件日志 seqNo 连续", () => {
    const { runner, transport, clock } = makeRunner([0], { botDelay: [3000, 3000] });
    runner.start(1); // 座位 1 是 Bot 且先出
    expect(runner.engine.getContext().currentTurnSeat).toBe(1);
    // 该回合最后一条 TURN_CHANGED 带 clockOverride，剩余 = 3000（而非整回合时限）
    const turns = transport
      .batchesTo(0)
      .flatMap((b) => b.events)
      .filter((e) => e.kind === "TURN_CHANGED");
    const last = turns[turns.length - 1]!;
    const p = last.payload as { remainingMs: number; clockOverride?: boolean };
    expect(p.clockOverride).toBe(true);
    expect(p.remainingMs).toBe(3000);
    // 快照中的剩余时间与 Bot 延迟一致
    expect(runner.buildSnapshot(0).table.turnRemainingMs).toBe(3000);
    // 3 秒后 Bot 出牌；之后事件日志应连续（覆盖事件已入日志，无空洞）
    clock.advance(3000);
    const epoch = runner.engine.getContext().epoch;
    const { replayed } = runner.joinSession(0, epoch, 0);
    let prev = 0;
    for (const e of replayed) {
      expect(e.seqNo).toBe(prev + 1);
      prev = e.seqNo;
    }
    expect(prev).toBe(runner.engine.getContext().seqNo);
  });
});
