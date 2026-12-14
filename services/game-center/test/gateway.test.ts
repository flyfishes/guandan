import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import WebSocket from "ws";
import { createApp, type RunningServer } from "../src/main.js";
import type { Envelope } from "@guandan/protocol";
import { MsgType as MT } from "@guandan/protocol";

let app: RunningServer;
let base: string;
let wsBase: string;

function connect(path = "/ws"): Promise<{ ws: WebSocket; next: () => Promise<Envelope>; close: () => void }> {
  const ws = new WebSocket(`${wsBase}${path}`);
  const queue: Envelope[] = [];
  const waiters: Array<(e: Envelope) => void> = [];
  ws.on("message", (raw) => {
    const env = JSON.parse(raw.toString()) as Envelope;
    const w = waiters.shift();
    if (w) w(env);
    else queue.push(env);
  });
  return new Promise((resolve, reject) => {
    ws.on("open", () =>
      resolve({
        ws,
        next: () =>
          new Promise((res, rej) => {
            const t = setTimeout(() => rej(new Error("timeout waiting message")), 5000);
            if (queue.length > 0) {
              clearTimeout(t);
              res(queue.shift()!);
            } else waiters.push((e) => (clearTimeout(t), res(e)));
          }),
        close: () => ws.close(),
      }),
    );
    ws.on("error", reject);
  });
}

function send(ws: WebSocket, msgType: string, payload: unknown, msgId = Math.random().toString(36)): void {
  ws.send(JSON.stringify({ msgId, msgType, timestampMs: Date.now(), payload }));
}

/** 读取直到收到指定类型 */
async function until(c: { next: () => Promise<Envelope> }, msgType: string, max = 20): Promise<Envelope> {
  for (let i = 0; i < max; i++) {
    const e = await c.next();
    if (e.msgType === msgType) return e;
  }
  throw new Error(`not received: ${msgType}`);
}

beforeAll(async () => {
  app = createApp({ port: 0, playEndpoint: "ws://test/ws/play", botDelayMs: [0, 0] });
  await new Promise<void>((resolve) => app.httpServer.listen(0, "127.0.0.1", () => resolve()));
  const addr = app.httpServer.address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
  wsBase = `ws://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await app.close();
});

describe("HTTP 端点", () => {
  it("GET /healthz 返回 ok", async () => {
    const r = await fetch(`${base}/healthz`);
    expect(r.status).toBe(200);
    expect(((await r.json()) as { ok: boolean }).ok).toBe(true);
  });
  it("未知路径 404", async () => {
    const r = await fetch(`${base}/nope`);
    expect(r.status).toBe(404);
  });
  it("回放查询：不存在返回 404", async () => {
    const r = await fetch(`${base}/api/replay/ZZZZZZ`);
    expect(r.status).toBe(404);
  });
});

describe("WebSocket 信令", () => {
  it("未登录发送业务消息被拒绝（NOT_AUTHED）", async () => {
    const c = await connect();
    send(c.ws, MT.GC_ROOM_CREATE_REQ, { roomKind: "FRIEND" });
    const e = await c.next();
    expect(e.msgType).toBe(MT.SYS_ERROR_NOTIFY);
    expect((e.payload as { code: string }).code).toBe("NOT_AUTHED");
    c.close();
  });

  it("非法信封返回 PROTOCOL_ERROR", async () => {
    const c = await connect();
    c.ws.send("{bad json");
    const e = await c.next();
    expect(e.msgType).toBe(MT.SYS_ERROR_NOTIFY);
    expect((e.payload as { code: string }).code).toBe("PROTOCOL_ERROR");
    c.close();
  });

  it("心跳", async () => {
    const c = await connect();
    send(c.ws, MT.SYS_HEARTBEAT_PING, {});
    const e = await c.next();
    expect(e.msgType).toBe(MT.SYS_HEARTBEAT_PONG);
    c.close();
  });

  it("完整链路：登录 → 创建好友房 → 加 3 个电脑 → 开局 → 连接 Play Center → 收到快照与增量", async () => {
    const c = await connect();
    send(c.ws, MT.GC_AUTH_REQ, { nickname: "链路测试" });
    const auth = await until(c, MT.GC_AUTH_RESP);
    const userId = (auth.payload as { userId: string }).userId;
    expect(userId).toMatch(/^u_/);

    send(c.ws, MT.GC_ROOM_CREATE_REQ, { roomKind: "FRIEND" });
    const roomEnv = await until(c, MT.GC_ROOM_STATE_SYNC);
    const room = roomEnv.payload as { roomId: string; roomCode: string };
    expect(room.roomCode).toMatch(/^\d{6}$/);

    send(c.ws, MT.GC_ADD_BOT_REQ, { seatNo: 1, difficulty: "EASY" });
    await until(c, MT.GC_ROOM_STATE_SYNC);
    send(c.ws, MT.GC_ADD_BOT_REQ, { seatNo: 2, difficulty: "MEDIUM" });
    await until(c, MT.GC_ROOM_STATE_SYNC);
    send(c.ws, MT.GC_ADD_BOT_REQ, { seatNo: 3, difficulty: "MASTER" });
    await until(c, MT.GC_ROOM_STATE_SYNC);

    send(c.ws, MT.GC_ROOM_START_REQ, { firstLeaderSeat: 0 });
    // 服务会下发两条 MATCH_FOUND：一条是请求响应（不含 token），一条是带 sessionToken 的通知
    let token = "";
    let hostMode = "";
    for (let i = 0; i < 4 && !token; i++) {
      const e = await until(c, MT.GC_MATCH_FOUND_NOTIFY);
      const p = e.payload as { sessionToken?: string; hostMode: string };
      hostMode = p.hostMode;
      if (p.sessionToken) token = p.sessionToken;
    }
    expect(hostMode).toBe("SERVER");
    expect(token).toMatch(/^st_/);

    // 连接 Play Center
    const pc = await connect("/ws/play");
    send(pc.ws, MT.PC_JOIN_SESSION_REQ, { userId, sessionToken: token });
    const join = await pc.next();
    expect(join.msgType).toBe(MT.PC_JOIN_SESSION_REQ);
    expect((join.payload as { ok: boolean; seatNo: number }).ok).toBe(true);
    expect((join.payload as { seatNo: number }).seatNo).toBe(0);
    const snap = await until(pc, MT.PC_GAME_SNAPSHOT);
    const s = snap.payload as { viewerSeat: number; myHand: unknown[]; players: Array<{ isBot: boolean }> };
    expect(s.viewerSeat).toBe(0);
    expect(s.myHand).toHaveLength(27);
    expect(s.players.filter((p) => p.isBot)).toHaveLength(3);

    // 快照中 table.turnSeq 即为当前轮次；座位 0 是真人且在线，服务端等待其出牌
    const table = (snap.payload as { table: { turnSeq: number; currentTurnSeat: number } }).table;
    expect(table.currentTurnSeat).toBe(0);
    const ctx = app.runners.values().next().value!.engine.getContext();
    expect(table.turnSeq).toBe(ctx.turnSeq);
    send(pc.ws, MT.PC_PLAY_CARDS_REQ, { isPass: false, cardIds: [ctx.hands[0]![0]!.id], turnSeq: ctx.turnSeq });
    let got = false;
    for (let i = 0; i < 10 && !got; i++) {
      const e = await pc.next();
      if (e.msgType === MT.PC_EVENT_BATCH) {
        const b = e.payload as { events: Array<{ kind: string }> };
        got = b.events.some((ev) => ev.kind === "PLAYED");
      }
    }
    expect(got).toBe(true);
    expect(ctx.hands[0]!.length).toBe(26);

    // 过期 turnSeq 被拒绝
    send(pc.ws, MT.PC_PLAY_CARDS_REQ, { isPass: true, cardIds: [], turnSeq: ctx.turnSeq + 100 });
    const err = await until(pc, MT.PC_ERROR_NOTIFY);
    expect((err.payload as { code: string }).code).toBe("STALE_TURN");

    pc.close();
    c.close();
  });

  it("无效 sessionToken 连接 Play Center 被关闭", async () => {
    const pc = await connect("/ws/play");
    send(pc.ws, MT.PC_JOIN_SESSION_REQ, { userId: "x", sessionToken: "invalid" });
    const e = await pc.next();
    expect(e.msgType).toBe(MT.SYS_ERROR_NOTIFY);
    expect((e.payload as { code: string }).code).toBe("INVALID_TOKEN");
    pc.close();
  });

  it("战局查询：未登录用户无战绩", async () => {
    const c = await connect();
    send(c.ws, MT.GC_AUTH_REQ, { nickname: "stat" });
    await until(c, MT.GC_AUTH_RESP);
    send(c.ws, MT.GC_STATS_QUERY_REQ, {});
    const e = await until(c, MT.GC_STATS_QUERY_RESP);
    const p = e.payload as { ok: boolean; stats: { totalMatches: number } };
    expect(p.ok).toBe(true);
    expect(p.stats.totalMatches).toBe(0);
    c.close();
  });
});
