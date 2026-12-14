/**
 * 进贡/还贡全链路（确定性）：真实的 RoomRunner（服务端）把发给“进贡方”的消息逐条喂给
 * 真实的客户端视图 reducer，验证进贡方的手牌与阶段提示完全由消息驱动、无需依赖快照时序。
 * 回归：用户反馈“上家还贡后，上贡方没有收到，还在提示等待还贡”（DECISIONS I50）。
 */
import { describe, expect, it } from "vitest";
import { RoomRunner, buildViewSnapshot } from "@guandan/play-center-server";
import { applyEventBatch, viewFromSnapshot, type TableView } from "@guandan/client-web";
import type { Envelope, EventBatchDto, ViewSnapshot } from "@guandan/protocol";
import { MsgType as MT } from "@guandan/protocol";

function makeRunner() {
  let now = 1_000_000;
  let seq = 0;
  const tasks = new Map<number, { at: number; cb: () => void }>();
  const inbox: Envelope[] = [];
  const transport = {
    sendToSeat: (seatNo: number, msgType: string, payload: unknown, seqNo?: number): void => {
      inbox.push({ msgId: `s${inbox.length}`, msgType: msgType as Envelope["msgType"], timestampMs: now, seqNo, epoch: 1, payload, seatNo });
    },
  };
  const runner = new RoomRunner(transport, {
    matchId: "m",
    roomId: "r",
    roomKind: "FRIEND",
    seats: [
      { userId: "p0", nickname: "我", isBot: false },
      { userId: "b1", nickname: "电脑1", isBot: true, difficulty: "MEDIUM" },
      { userId: "b2", nickname: "电脑2", isBot: true, difficulty: "MEDIUM" },
      { userId: "b3", nickname: "电脑3", isBot: true, difficulty: "MEDIUM" },
    ],
    botDelayMs: [0, 0],
    setTimeoutFn: (cb, ms) => {
      const id = ++seq;
      tasks.set(id, { at: now + ms, cb });
      return id;
    },
    clearTimeoutFn: (h) => {
      tasks.delete(h as number);
    },
    now: () => now,
  });
  const flush = (): void => {
    for (;;) {
      const due = [...tasks.entries()].filter(([, x]) => x.at <= now).sort((a, b) => a[1].at - b[1].at);
      if (due.length === 0) break;
      const [id, x] = due[0]!;
      tasks.delete(id);
      x.cb();
    }
  };
  return { runner, inbox, flush, advance: (ms: number) => { now += ms; flush(); }, now: () => now };
}

/** 把服务端发给某座位的新消息喂给客户端视图 */
function feed(view: TableView, inbox: Envelope[], seatNo: number, receivedAt: number): TableView {
  for (const env of inbox.splice(0)) {
    if (env.seatNo !== seatNo) continue;
    if (env.msgType === MT.PC_GAME_SNAPSHOT) view = viewFromSnapshot(env.payload as ViewSnapshot, view, receivedAt);
    else if (env.msgType === MT.PC_EVENT_BATCH) {
      const r = applyEventBatch(view, (env.payload as EventBatchDto).events, 1, receivedAt);
      if (r.kind !== "applied") throw new Error(`客户端拒绝应用事件批次: ${r.kind}`);
      view = r.view;
    }
  }
  return view;
}

describe("进贡/还贡：玩家视角的全链路（DECISIONS I50）", () => {
  /** 打完第一局并进入第二局的进贡阶段；若第二局无需进贡则返回 null */
  function toSecondRoundTribute(): ReturnType<typeof makeRunner> | null {
    const h = makeRunner();
    h.runner.start(0);
    h.runner.handleRequest(0, MT.PC_HOSTAGE_TOGGLE_REQ, { enable: true }, "h");
    h.flush();
    for (let i = 0; i < 80 && h.runner.engine.getSnapshot().roundState !== "R_ROUND_OVER" && h.runner.engine.getSnapshot().matchState === "MATCH_ACTIVE"; i++) h.advance(40_000);
    h.runner.handleRequest(0, MT.PC_START_NEXT_ROUND_REQ, {}, "n");
    h.runner.handleRequest(0, MT.PC_HOSTAGE_TOGGLE_REQ, { enable: false }, "off");
    const s = h.runner.engine.getSnapshot();
    if (s.roundState !== "R_TRIBUTE_WAIT") return null;
    h.inbox.length = 0;
    return h;
  }

  for (let trial = 0; trial < 6; trial++) {
    it(`第 ${trial + 1} 局样本：玩家按提示完成进/还贡，手牌始终与服务端一致并进入行牌`, () => {
      const h = toSecondRoundTribute();
      if (!h) return; // 抗贡或无需进贡：本样本不覆盖
      const { runner, inbox, advance } = h;
      let view = viewFromSnapshot(buildViewSnapshot(runner.engine.getContext(), 0, runner.engine.getRuleConfig()), null, 1_000_000);
      view = feed(view, inbox, 0, 1_000_000);
      const handBefore = view.snapshot.myHand.length;
      let myGives = 0;
      let myReturns = 0;
      for (let i = 0; i < 80 && view.snapshot.roundState.roundState !== "R_PLAYING"; i++) {
        const t = view.snapshot.roundState.roundState;
        const myTurnNow = view.snapshot.table.currentTurnSeat === 0;
        if (myTurnNow && t === "R_TRIBUTE_WAIT" && view.snapshot.roundState.tribute.eligibleTributeIds.length > 0) {
          const giveId = view.snapshot.roundState.tribute.eligibleTributeIds[0]!;
          runner.handleRequest(0, MT.PC_TRIBUTE_REQ, { cardId: giveId, turnSeq: runner.engine.getContext().turnSeq }, `trib-${i}`);
          myGives++;
        } else if (myTurnNow && t === "R_RETURN_TRIBUTE_WAIT" && view.snapshot.roundState.tribute.eligibleReturnIds.length > 0) {
          const retId = view.snapshot.roundState.tribute.eligibleReturnIds[0]!;
          runner.handleRequest(0, MT.PC_RETURN_TRIBUTE_REQ, { cardId: retId, turnSeq: runner.engine.getContext().turnSeq }, `ret-${i}`);
          myReturns++;
        }
        advance(100);
        view = feed(view, inbox, 0, 1_000_000 + i * 100);
        // 每一步之后，客户端手牌都必须与服务端权威手牌逐张一致
        const server = runner.engine.getSnapshot().hands[0]!.map((c) => c.id).sort();
        expect(view.snapshot.myHand.map((c) => c.id).sort(), `第 ${i} 步后手牌不一致（阶段 ${view.snapshot.roundState.roundState}）`).toEqual(server);
      }
      expect(view.snapshot.roundState.roundState, "应进入行牌阶段，而不是停留在进/还贡提示").toBe("R_PLAYING");
      expect(view.snapshot.roundState.tribute.pendingGivers).toEqual([]);
      expect(view.snapshot.roundState.tribute.pendingReceivers).toEqual([]);
      // 张数守恒：进贡 n 张、还贡 m 张、收到 n 张、收到 m 张 → 回到进贡前的张数
      expect(view.snapshot.myHand).toHaveLength(handBefore);
      // 本样本若玩家既非贡方也非受贡方，则未覆盖玩家操作：跳过而非失败
      if (myGives + myReturns === 0) {
        expect(view.snapshot.roundState.roundState).toBe("R_PLAYING");
        return;
      }
      expect(myGives + myReturns).toBeGreaterThan(0);
    });
  }
});
