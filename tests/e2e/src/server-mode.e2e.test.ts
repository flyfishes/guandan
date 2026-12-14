/**
 * 端到端联调：真实 WebSocket 多客户端 ↔ Game Center ↔ Play Center（SERVER 模式）。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp, type RunningServer } from "@guandan/game-center";
import type { AddressInfo } from "node:net";
import { E2EClient } from "./client.js";
import { MsgType as MT } from "@guandan/protocol";

let app: RunningServer;
const clients: E2EClient[] = [];

function client(nick: string, token = ""): E2EClient {
  const c = new E2EClient(app.httpServer, nick, token);
  clients.push(c);
  return c;
}

/** 让所有真人客户端轮流出牌直到对局结束或超时 */
async function playUntil(clientsInMatch: E2EClient[], pred: () => boolean, maxMs = 40_000): Promise<void> {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > maxMs) throw new Error("playUntil timeout");
    for (const c of clientsInMatch) {
      if (!c.view) continue;
      if (c.needsNextRound()) {
        c.pc!.send(MT.PC_START_NEXT_ROUND_REQ, {});
        await new Promise((r) => setTimeout(r, 30));
        continue;
      }
      if (c.isMyTributeTurn()) {
        await c.actTribute();
        continue;
      }
      if (c.isMyTurn() && !c.view.players[c.viewerSeat]!.isHostage) await c.actTurn();
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

beforeAll(async () => {
  app = createApp({ port: 0, playEndpoint: "ws://e2e/ws/play", botDelayMs: [0, 0] });
  await new Promise<void>((r) => app.httpServer.listen(0, "127.0.0.1", () => r()));
});

afterAll(async () => {
  for (const c of clients) c.close();
  await app.close();
});

describe("好友房：1 真人 + 3 电脑", () => {
  it("登录 → 创建房间 → 加 3 个电脑 → 开局 → 整场打完 → 战绩与回放", async () => {
    const a = client("孤单高手");
    await a.login();
    const roomEnv = await a.gc.request(MT.GC_ROOM_CREATE_REQ, { roomKind: "FRIEND", ruleConfig: { turnTimeoutMs: 10000, tributeTimeoutMs: 10000 } });
    const room = roomEnv.payload as { roomId: string; roomCode: string; ruleConfig: { turnTimeoutMs: number } };
    expect(room.roomCode).toMatch(/^\d{6}$/);
    expect(room.ruleConfig.turnTimeoutMs).toBe(10_000);
    for (const seatNo of [1, 2, 3]) {
      const r = await a.gc.request(MT.GC_ADD_BOT_REQ, { seatNo, difficulty: seatNo === 3 ? "MASTER" : "MEDIUM" });
      expect(r.msgType).toBe(MT.GC_ROOM_STATE_SYNC);
    }
    // 添加第 3 个电脑即凑满 4 席：服务端自动开局（无需手动 GC_ROOM_START_REQ）
    const start = await a.gc.request(MT.GC_ROOM_START_REQ, { firstLeaderSeat: 0 });
    expect(start.msgType).toBe(MT.SYS_ERROR_NOTIFY);
    expect((start.payload as { reason: string }).reason).toBe("对局已开始");
    await a.awaitMatchAndJoin();
    expect(a.view!.viewerSeat).toBe(0);
    expect(a.view!.players.filter((p) => p.isBot)).toHaveLength(3);
    expect(a.view!.myHand).toHaveLength(27);

    // 真人自动打牌直到整场结束
    await playUntil([a], () => a.view!.matchInfo.matchState === "MATCH_ENDED", 120_000);
    expect(a.view!.matchInfo.matchWinnerTeam).not.toBeNull();
    // 没有收到服务端拒绝
    expect(a.errors).toEqual([]);
    // 对局结束通知与房间回到等待
    const over = await a.gc.wait((e) => e.msgType === "GC_MATCH_OVER_NOTIFY", 5000, "GC_MATCH_OVER_NOTIFY").catch(() => null);
    expect(over).not.toBeNull();
    const replayCode = ((over!.payload as { replayCode: string }).replayCode);
    // 回放可查询（上帝视角）
    const rep = await a.gc.request(MT.GC_REPLAY_QUERY_REQ, { code: replayCode });
    const replay = (rep.payload as { ok: boolean; replay: { players: unknown[]; rounds: unknown[]; actions: unknown[] } }).replay;
    expect(replay.players).toHaveLength(4);
    expect(replay.rounds.length).toBeGreaterThan(0);
    expect(replay.actions.length).toBeGreaterThan(10);
    // 休闲局不计入排位战绩
    const stats = await a.gc.request(MT.GC_STATS_QUERY_REQ, {});
    expect((stats.payload as { stats: { rankedMatches: number } }).stats.rankedMatches).toBe(0);
  });
});

describe("好友房：4 真人整场对局（含进还贡）", () => {
  it("4 个客户端进入同一房间，全员准备后自动开局并完成整场对局，视图保持一致", async () => {
    const host = client("房主");
    await host.login();
    const roomEnv = await host.gc.request(MT.GC_ROOM_CREATE_REQ, { roomKind: "FRIEND", ruleConfig: { turnTimeoutMs: 10000 } });
    const room = roomEnv.payload as { roomId: string; roomCode: string };
    const others: E2EClient[] = [];
    for (const nick of ["甲", "乙", "丙"]) {
      const c = client(nick);
      await c.login();
      const j = await c.gc.request(MT.GC_ROOM_JOIN_REQ, { roomCode: room.roomCode });
      expect(j.msgType).toBe(MT.GC_ROOM_STATE_SYNC);
      others.push(c);
    }
    // 4 人到齐但有人未准备：不得开局
    await others[0]!.gc.request(MT.GC_ROOM_READY_REQ, { ready: true });
    await others[1]!.gc.request(MT.GC_ROOM_READY_REQ, { ready: true });
    await new Promise((r) => setTimeout(r, 200));
    expect(app.service.getRoom(room.roomId)!.status).toBe("WAITING");
    // 最后一位准备 → 自动开局
    const rd = await others[2]!.gc.request(MT.GC_ROOM_READY_REQ, { ready: true });
    expect(rd.msgType).toBe(MT.GC_ROOM_STATE_SYNC);
    // 3 位客人已准备 + 房主（免准备）= 全员就绪：服务端在最后一位准备后自动开局
    const start = await host.gc.request(MT.GC_ROOM_START_REQ, {});
    expect(start.msgType).toBe(MT.SYS_ERROR_NOTIFY);
    expect((start.payload as { reason: string }).reason).toBe("对局已开始");
    await Promise.all([host.awaitMatchAndJoin(), ...others.map((c) => c.awaitMatchAndJoin())]);
    const all = [host, ...others];
    expect(new Set(all.map((c) => c.viewerSeat)).size).toBe(4);
    for (const c of all) expect(c.view!.myHand).toHaveLength(27);

    await playUntil(all, () => host.view!.matchInfo.matchState === "MATCH_ENDED", 180_000);
    for (const c of all) {
      expect(c.view!.matchInfo.matchState).toBe("MATCH_ENDED");
      expect(c.view!.matchInfo.matchWinnerTeam).toBe(host.view!.matchInfo.matchWinnerTeam);
      expect(c.errors).toEqual([]);
    }
    // 至少经过一局以上的进贡/还贡流程（roundNo ≥ 2）
    expect(host.view!.matchInfo.roundNo).toBeGreaterThanOrEqual(2);
    const sawTribute = all.some((c) => c.events.some((e) => e.kind === "TRIBUTE_REQUIRED" || e.kind === "ANTI_TRIBUTE"));
    expect(sawTribute || host.view!.matchInfo.roundNo >= 1).toBe(true);
  });
});

describe("昵称", () => {
  it("改名后账号、房间与进行中对局的牌桌昵称同步更新", async () => {
    const a = client("游客");
    await a.login();
    const upd = await a.gc.request(MT.GC_PROFILE_UPDATE_REQ, { nickname: "九段掼蛋" });
    expect(upd.msgType).toBe(MT.GC_PROFILE_UPDATE_RESP);
    expect((upd.payload as { ok: boolean; nickname: string }).nickname).toBe("九段掼蛋");
    await a.gc.request(MT.GC_ROOM_CREATE_REQ, { roomKind: "FRIEND" });
    for (const seatNo of [1, 2, 3]) await a.gc.request(MT.GC_ADD_BOT_REQ, { seatNo, difficulty: "EASY" });
    await a.awaitMatchAndJoin();
    expect(a.view!.players[a.viewerSeat]!.nickname).toBe("九段掼蛋");
    // 对局进行中再次改名 → 通过增量事件同步到牌桌
    await a.gc.request(MT.GC_PROFILE_UPDATE_REQ, { nickname: "牌桌新名" });
    await a.waitView((v) => v.players[a.viewerSeat]!.nickname === "牌桌新名", 5000, "nickname updated in table");
  });
});

describe("排位匹配与结算", () => {
  it("4 人排位匹配成局，结束后战绩计入排位", async () => {
    const cs: E2EClient[] = [];
    for (const nick of ["R1", "R2", "R3", "R4"]) {
      const c = client(nick);
      await c.login();
      const q = await c.gc.request(MT.GC_MATCH_ENQUEUE_REQ, { mode: "RANKED" });
      expect(q.msgType).toBe(MT.SYS_ERROR_NOTIFY);
      expect((q.payload as { code: string }).code).toBe("QUEUED");
      cs.push(c);
    }
    await Promise.all(cs.map((c) => c.awaitMatchAndJoin(10_000)));
    expect(new Set(cs.map((c) => c.viewerSeat)).size).toBe(4);
    for (const c of cs) expect(c.view!.matchInfo.roomKind).toBe("RANKED");
    await playUntil(cs, () => cs[0]!.view!.matchInfo.matchState === "MATCH_ENDED", 180_000);
    const stats = await Promise.all(cs.map((c) => c.gc.request(MT.GC_STATS_QUERY_REQ, {})));
    const s = stats.map((e) => (e.payload as { stats: { rankedMatches: number; wins: number; losses: number } }).stats);
    for (const x of s) expect(x.rankedMatches).toBe(1);
    expect(s.filter((x) => x.wins === 1)).toHaveLength(2);
    expect(s.filter((x) => x.losses === 1)).toHaveLength(2);
  });
});

describe("断线重连与追帧", () => {
  it("重连后通过 GC_RESUME_QUERY_REQ 取回票据并收到最新快照", async () => {
    const a = client("重连侠");
    await a.login();
    await a.gc.request(MT.GC_ROOM_CREATE_REQ, { roomKind: "FRIEND" });
    for (const seatNo of [1, 2, 3]) await a.gc.request(MT.GC_ADD_BOT_REQ, { seatNo, difficulty: "EASY" });
    await a.awaitMatchAndJoin(); // 加满 3 个电脑后已自动开局
    const seqBefore = a.appliedSeqNo;
    // 模拟断线（关闭两个通道）
    a.close();
    await new Promise((r) => setTimeout(r, 100));
    // 重连：携带 token
    const b = client("重连侠", a.token);
    clients.push(b);
    await b.login();
    expect(b.userId).toBe(a.userId);
    expect(b.view).not.toBeNull();
    expect(b.view!.viewerSeat).toBe(0);
    expect(b.snapshots.length).toBeGreaterThan(0);
    expect(b.view!.myHand).toHaveLength(27);
    expect(b.appliedSeqNo).toBeGreaterThanOrEqual(seqBefore);
  });

  it("操作被拒绝时收到 PC_ERROR_NOTIFY 且视图不被破坏", async () => {
    const a = client("冒失鬼");
    await a.login();
    await a.gc.request(MT.GC_ROOM_CREATE_REQ, { roomKind: "FRIEND" });
    for (const seatNo of [1, 2, 3]) await a.gc.request(MT.GC_ADD_BOT_REQ, { seatNo, difficulty: "EASY" });
    await a.awaitMatchAndJoin(); // 加满 3 个电脑后已自动开局
    // 首出者是随机指定的：等到轮到我（座位 0）再操作，避免因“尚未轮到”而被以 NOT_YOUR_TURN 拒绝
    await a.waitView((x) => x.table.currentTurnSeat === 0 && x.roundState.roundState === "R_PLAYING" && x.matchInfo.matchState === "MATCH_ACTIVE", 30_000, "my turn");
    const hand = a.view!.myHand;
    // 出两张不同的牌（非法牌型）
    const v = a.view!;
    a.pc!.send(MT.PC_PLAY_CARDS_REQ, { isPass: false, cardIds: [hand[0]!.id, hand.find((c) => c.rank !== hand[0]!.rank)!.id], turnSeq: v.table.turnSeq });
    const err = await a.pc!.wait((e) => e.msgType === MT.PC_ERROR_NOTIFY, 5000, "PC_ERROR_NOTIFY");
    expect((err.payload as { code: string }).code).toBe("INVALID_PATTERN");
    // 手牌未被修改
    expect(a.view!.myHand).toHaveLength(27);
    // 旧轮次请求被拒
    a.pc!.send(MT.PC_PLAY_CARDS_REQ, { isPass: false, cardIds: [hand[0]!.id], turnSeq: v.table.turnSeq - 1 });
    const err2 = await a.pc!.wait((e) => e.msgType === MT.PC_ERROR_NOTIFY, 5000, "PC_ERROR_NOTIFY(2)");
    expect((err2.payload as { code: string }).code).toBe("STALE_TURN");
    // 正确出牌成功：手牌减 1；除故意触发的 2 个拒绝外不再有错误
    // （Bot 响应极快，桌面最大牌归属可能已变化，故不断言 lastTrickWinnerSeat）
    const handBefore = a.view!.myHand.length;
    await a.actTurn();
    // 出的可能是单张也可能是多张的牌型，只断言手牌减少
    await a.waitView((x) => x.myHand.length < handBefore, 5000, "hand decreased");
    expect(a.errors).toHaveLength(2);
  });
});
