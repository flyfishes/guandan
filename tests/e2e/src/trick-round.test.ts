import { describe, expect, it } from "vitest";
import { RoomRunner } from "@guandan/play-center-server";
import { applyEventBatch, viewFromSnapshot, type TableView } from "@guandan/client-web";
import { buildViewSnapshot } from "@guandan/play-center-server";
import type { Envelope, EventBatchDto, ViewSnapshot } from "@guandan/protocol";
import { MsgType as MT } from "@guandan/protocol";

describe("桌面一圈展示（DECISIONS I64）", () => {
  it("服务端 isNewTrick 驱动客户端新一轮清空：圈内累积、跨圈清空", () => {
    let now = 1_000_000; let seq = 0; const tasks = new Map<number, { at: number; cb: () => void }>();
    const inbox: Envelope[] = [];
    const runner = new RoomRunner({ sendToSeat: (seatNo, msgType, payload, seqNo) => { inbox.push({ msgId: "", msgType: msgType as Envelope["msgType"], timestampMs: now, seqNo, epoch: 1, payload, seatNo }); } }, { matchId: "m", roomId: "r", roomKind: "FRIEND", seats: [{ userId: "p0", isBot: false }, { userId: "b1", isBot: true, difficulty: "MEDIUM" }, { userId: "b2", isBot: true, difficulty: "MEDIUM" }, { userId: "b3", isBot: true, difficulty: "MEDIUM" }], botDelayMs: [60, 90], setTimeoutFn: (cb, ms) => { const id = ++seq; tasks.set(id, { at: now + ms, cb }); return id; }, clearTimeoutFn: (h) => { tasks.delete(h as number); }, now: () => now });
    runner.start(0);
    const flush = (): void => { for (;;) { const due = [...tasks.entries()].filter(([, x]) => x.at <= now); if (!due.length) break; const [id, x] = due[0]!; tasks.delete(id); x.cb(); } };
    let view: TableView | null = viewFromSnapshot(buildViewSnapshot(runner.engine.getContext(), 0, runner.engine.getRuleConfig()), null, now);
    const feed = (): void => {
      for (const env of inbox.splice(0)) {
        if (env.seatNo !== 0) continue;
        if (env.msgType === MT.PC_GAME_SNAPSHOT) view = viewFromSnapshot(env.payload as ViewSnapshot, view, now);
        else if (env.msgType === MT.PC_EVENT_BATCH) {
          const r = applyEventBatch(view!, (env.payload as EventBatchDto).events, 1, now);
          if (r.kind === "applied") view = r.view;
          else stats.rejected = (stats.rejected ?? 0) + 1;
        }
      }
    };
    flush(); feed();
    const stats: { rejected?: number; trickSamples?: number; maxTrick?: number } = {};
    // 从第一局起持续采样；真人托管让 Bot 间互相出牌；局间续开直到收集足够的圈生命周期
    runner.handleRequest(0, MT.PC_HOSTAGE_TOGGLE_REQ, { enable: true }, "h");
    const history: Array<{ trickSeats: number[]; lastSeat: number }> = [];
    for (let i = 0; i < 6000 && history.length < 40 && runner.engine.getSnapshot().matchState === "MATCH_ACTIVE"; i++) {
      now += 30; flush(); feed();
      const st = runner.engine.getSnapshot();
      if (st.roundState === "R_ROUND_OVER") runner.handleRequest(0, MT.PC_START_NEXT_ROUND_REQ, {}, `n-${i}`);
      const trick = view!.trick;
      if (st.roundState === "R_PLAYING") {
        stats.trickSamples = (stats.trickSamples ?? 0) + 1;
        stats.maxTrick = Math.max(stats.maxTrick ?? 0, trick.length);
        if (trick.length > 0) {
          const last = trick[trick.length - 1]!;
          history.push({ trickSeats: trick.map((t: { seatNo: number }) => t.seatNo), lastSeat: last.seatNo });
        }
      }
    }
    // 抽查：每条记录中 trick 至少包含 lastSeat；新一轮开始后上一圈的其它座位被清掉
    expect(history.length).toBeGreaterThan(3);
    let prevSeats: number[] = [];
    let resets = 0;
    for (const h of history) {
      expect(h.trickSeats).toContain(h.lastSeat);
      // 新圈开始：上一圈有其它座位，现在只剩 1 个座位
      if (prevSeats.length > 1 && h.trickSeats.length === 1) resets += 1;
      prevSeats = h.trickSeats;
    }
    expect(resets).toBeGreaterThan(0); // 至少经历一次“新一轮清空”
  }, 60_000);
});
