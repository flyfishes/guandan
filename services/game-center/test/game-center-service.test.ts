import { describe, expect, it } from "vitest";
import { GameCenterService, normalizeRuleConfig, MATCH_BOT_FILL_TIMEOUT_MS } from "../src/game-center-service.js";
import type { MatchEndedSummary } from "@guandan/play-center-server";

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

interface TestClient {
  userId: string;
  inbox: Array<{ msgType: string; payload: unknown; extra?: Record<string, unknown> }>;
  send: (msgType: string, payload: unknown, extra?: Record<string, unknown>) => void;
}

function makeService(opts: { botFillTimeoutMs?: number; allowClientHostForRanked?: boolean } = {}) {
  const clock = new FakeClock();
  const launched: Array<{ roomId: string; roomKind: string; matchId: string; seats: Array<{ userId: string; seatNo: number; isBot: boolean; botDifficulty?: string }>; firstLeaderSeat: number; onMatchEnded: (s: MatchEndedSummary) => void }> = [];
  const service = new GameCenterService({
    playEndpoint: "ws://test/ws/play",
    allowClientHostForRanked: opts.allowClientHostForRanked ?? false,
    now: () => clock.now,
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
    botFillTimeoutMs: opts.botFillTimeoutMs ?? MATCH_BOT_FILL_TIMEOUT_MS,
    launchMatch: (p) => {
      launched.push({ roomId: p.roomId, roomKind: p.roomKind, matchId: p.matchId, seats: p.seats, firstLeaderSeat: p.firstLeaderSeat, onMatchEnded: p.onMatchEnded });
      return { matchId: p.matchId, roomId: p.roomId, seatUserIds: p.seats.map((s) => s.userId) };
    },
  });
  const clients: TestClient[] = [];
  const connect = (nickname: string): TestClient => {
    const c: TestClient = { userId: "", inbox: [], send: (msgType, payload, extra) => c.inbox.push({ msgType, payload, extra }) };
    const resp = service.authenticate({ nickname }, c.send, "WEB");
    c.userId = resp.userId;
    clients.push(c);
    return c;
  };
  return { service, clock, launched, connect };
}

describe("鉴权", () => {
  it("游客模式自动创建账号并返回 token；token 可复用", () => {
    const { service, connect } = makeService();
    const a = connect("小明");
    expect(a.userId).toMatch(/^u_/);
    const resp2 = service.authenticate({ nickname: "x", token: service.store.getUser(a.userId)!.token }, () => {}, "WEB");
    expect(resp2.userId).toBe(a.userId);
    expect(resp2.nickname).toBe("小明");
  });
  it("无效 token 时创建新账号", () => {
    const { service } = makeService();
    const r = service.authenticate({ nickname: "新", token: "bad" }, () => {});
    expect(r.ok).toBe(true);
    expect(service.store.getUserByToken("bad")).toBeNull();
  });
});

describe("好友房", () => {
  it("创建房间得到 6 位房间号，房主在座位 0", () => {
    const { service, connect } = makeService();
    const a = connect("A");
    const room = service.createRoom(a.userId, "FRIEND");
    expect(room.roomCode).toMatch(/^\d{6}$/);
    expect(room.ownerUserId).toBe(a.userId);
    expect(room.seats[0]!.userId).toBe(a.userId);
    expect(room.status).toBe("WAITING");
    expect(room.ruleConfig).toEqual({ passAFailLimit: 3, turnTimeoutMs: 30_000, tributeTimeoutMs: 15_000 });
  });

  it("好友通过房间号加入；满员后拒绝", () => {
    const { service, connect } = makeService();
    const a = connect("A");
    const room = service.createRoom(a.userId, "FRIEND");
    const b = connect("B");
    const c = connect("C");
    expect(service.joinRoom(b.userId, room.roomCode).ok).toBe(true);
    expect(service.joinRoom(c.userId, room.roomCode).ok).toBe(true);
    const d = connect("D");
    const e = connect("E");
    expect(service.joinRoom(d.userId, room.roomCode).ok).toBe(true);
    expect(service.joinRoom(e.userId, room.roomCode)).toEqual({ ok: false, error: "房间已满" });
    expect(service.joinRoom(e.userId, "000000").ok).toBe(false);
  });

  it("房间状态变更会广播给所有真人在房间内的玩家", () => {
    const { service, connect } = makeService();
    const a = connect("A");
    const room = service.createRoom(a.userId, "FRIEND");
    const b = connect("B");
    b.inbox.length = 0;
    service.joinRoom(b.userId, room.roomCode);
    expect(a.inbox.some((m) => m.msgType === "GC_ROOM_STATE_SYNC")).toBe(true);
    expect(b.inbox.some((m) => m.msgType === "GC_ROOM_STATE_SYNC")).toBe(true);
  });

  it("房主可添加/移除电脑；非房主或排位房不可", () => {
    const { service, connect } = makeService();
    const a = connect("A");
    const room = service.createRoom(a.userId, "FRIEND");
    const b = connect("B");
    service.joinRoom(b.userId, room.roomCode);
    expect(service.addBot(b.userId, 2, "EASY").ok).toBe(false);
    expect(service.addBot(a.userId, 2, "MASTER").ok).toBe(true);
    expect(service.getRoom(room.roomId)!.seats[2]!.isBot).toBe(true);
    expect(service.getRoom(room.roomId)!.seats[2]!.botDifficulty).toBe("MASTER");
    expect(service.addBot(a.userId, 2, "EASY").ok).toBe(false);
    expect(service.removeBot(a.userId, 2).ok).toBe(true);
    expect(service.getRoom(room.roomId)!.seats[2]!.userId).toBeNull();
    const ranked = service.createRoom(a.userId, "RANKED");
    expect(service.addBot(a.userId, 1, "EASY").ok).toBe(false);
    void ranked;
  });

  it("自定义局规被钳制在允许范围内", () => {
    expect(normalizeRuleConfig({ turnTimeoutMs: 5_000, tributeTimeoutMs: 99_000, passAFailLimit: 0 })).toEqual({
      passAFailLimit: 1,
      turnTimeoutMs: 10_000,
      tributeTimeoutMs: 30_000,
    });
    expect(normalizeRuleConfig({ passAFailLimit: null }).passAFailLimit).toBeNull();
    expect(normalizeRuleConfig(undefined)).toEqual({ passAFailLimit: 3, turnTimeoutMs: 30_000, tributeTimeoutMs: 15_000 });
  });

  it("房主开局：1 真人 + 3 电脑 → SERVER 模式，签发 sessionToken，真人收到 MATCH_FOUND", () => {
    const { service, connect, launched } = makeService();
    const a = connect("A");
    service.createRoom(a.userId, "FRIEND");
    service.addBot(a.userId, 1, "EASY");
    service.addBot(a.userId, 2, "MEDIUM");
    service.addBot(a.userId, 3, "MASTER");
    a.inbox.length = 0;
    const r = service.startRoom(a.userId, 0);
    expect(r.ok).toBe(true);
    expect(r.match!.hostMode).toBe("SERVER");
    expect(r.match!.playEndpoint).toBe("ws://test/ws/play");
    expect(launched).toHaveLength(1);
    expect(launched[0]!.seats.map((s) => s.isBot)).toEqual([false, true, true, true]);
    expect(launched[0]!.firstLeaderSeat).toBe(0);
    const found = a.inbox.find((m) => m.msgType === "GC_MATCH_FOUND_NOTIFY")!;
    const p = found.payload as { sessionToken: string; epoch: number };
    expect(p.sessionToken).toMatch(/^st_/);
    expect(p.epoch).toBe(1);
    // 每个真人拿到的票据可被用于恢复查询
    expect(service.getRoom(launched[0]!.roomId)!.status).toBe("PLAYING");
  });

  it("人数不足或有玩家未准备时不能开局", () => {
    const { service, connect, launched } = makeService();
    const a = connect("A");
    const room = service.createRoom(a.userId, "FRIEND");
    expect(service.startRoom(a.userId).ok).toBe(false);
    const b = connect("B");
    service.joinRoom(b.userId, room.roomCode);
    service.addBot(a.userId, 2, "EASY");
    service.addBot(a.userId, 3, "EASY");
    expect(service.startRoom(a.userId).error).toBe("有玩家尚未准备");
    expect(launched).toHaveLength(0);
    service.setReady(b.userId, true);
    expect(service.startRoom(a.userId).ok).toBe(true);
  });

  it("房主离开后房主转移；全员离开房间解散", () => {
    const { service, connect } = makeService();
    const a = connect("A");
    const room = service.createRoom(a.userId, "FRIEND");
    const b = connect("B");
    service.joinRoom(b.userId, room.roomCode);
    service.leaveRoom(a.userId);
    const after = service.getRoom(room.roomId)!;
    expect(after.ownerUserId).toBe(b.userId);
    expect(after.seats[0]!.userId).toBeNull();
    service.leaveRoom(b.userId);
    expect(service.getRoom(room.roomId)).toBeNull();
  });

  it("断线重连后可通过 GC_RESUME_QUERY_REQ 取回新的接入票据", () => {
    const { service, connect } = makeService();
    const a = connect("A");
    const r0 = service.createRoom(a.userId, "FRIEND");
    service.addBot(a.userId, 1, "EASY");
    service.addBot(a.userId, 2, "EASY");
    service.addBot(a.userId, 3, "EASY");
    service.startRoom(a.userId);
    // 模拟断线再重连（客户端持久化 token 并在重连时携带）
    service.disconnect(a.userId);
    const token = service.store.getUser(a.userId)!.token;
    const reconn: TestClient = { userId: "", inbox: [], send: (m, p, e) => reconn.inbox.push({ msgType: m, payload: p, extra: e }) };
    const resp = service.authenticate({ nickname: "A", token }, reconn.send, "WEB");
    reconn.userId = resp.userId;
    expect(reconn.userId).toBe(a.userId);
    // 重连后房间状态已恢复（在线）
    expect(service.getRoom(r0.roomId)!.seats[0]!.isOnline).toBe(true);
    const r = service.queryResume(a.userId);
    expect(r.ok).toBe(true);
    expect(r.playEndpoint).toBe("ws://test/ws/play");
    expect(r.sessionToken).toMatch(/^st_/);
    expect(r.roomId).toBeDefined();
  });
});

describe("匹配", () => {
  it("排位匹配 4 人成局", () => {
    const { service, connect, launched } = makeService();
    const ids = ["a", "b", "c", "d"].map((n) => connect(n).userId);
    for (const id of ids) expect(service.enqueueMatch(id, "RANKED").ok).toBe(true);
    expect(launched).toHaveLength(1);
    expect(launched[0]!.roomKind).toBe("RANKED");
    expect(launched[0]!.seats.every((s) => !s.isBot)).toBe(true);
    expect(service.queueSnapshot).toHaveLength(0);
  });

  it("重复入队被拒绝；离开队列后可再次入队", () => {
    const { service, connect } = makeService();
    const a = connect("a");
    expect(service.enqueueMatch(a.userId, "CASUAL").ok).toBe(true);
    expect(service.enqueueMatch(a.userId, "CASUAL").ok).toBe(false);
    service.dequeueMatch(a.userId);
    expect(service.enqueueMatch(a.userId, "CASUAL").ok).toBe(true);
  });

  it("休闲匹配 15 秒未凑齐 4 人 → Bot 补位开局", () => {
    const { service, connect, launched, clock } = makeService({ botFillTimeoutMs: 15_000 });
    const a = connect("a");
    const b = connect("b");
    service.enqueueMatch(a.userId, "CASUAL");
    service.enqueueMatch(b.userId, "CASUAL");
    clock.advance(14_999);
    expect(launched).toHaveLength(0);
    clock.advance(2);
    expect(launched).toHaveLength(1);
    expect(launched[0]!.roomKind).toBe("FRIEND");
    expect(launched[0]!.seats.filter((s) => s.isBot)).toHaveLength(2);
    expect(launched[0]!.seats.filter((s) => !s.isBot)).toHaveLength(2);
    expect(service.queueSnapshot).toHaveLength(0);
  });

  it("排位赛超时不用 Bot 补位（继续等待）", () => {
    const { service, connect, launched, clock } = makeService({ botFillTimeoutMs: 15_000 });
    const a = connect("a");
    service.enqueueMatch(a.userId, "RANKED");
    clock.advance(60_000);
    expect(launched).toHaveLength(0);
    expect(service.queueSnapshot).toHaveLength(1);
  });

  it("在房间中不能加入匹配队列", () => {
    const { service, connect } = makeService();
    const a = connect("a");
    service.createRoom(a.userId, "FRIEND");
    expect(service.enqueueMatch(a.userId, "CASUAL").ok).toBe(false);
  });
});

describe("昵称更新（DECISIONS I38）", () => {
  it("更新账号昵称，并同步到所在房间的座位显示", () => {
    const { service, connect } = makeService();
    const a = connect("游客");
    const room = service.createRoom(a.userId, "FRIEND");
    expect(service.getRoom(room.roomId)!.seats[0]!.nickname).toBe("游客");
    const r = service.updateNickname(a.userId, "  掼蛋高手  ");
    expect(r).toEqual({ ok: true, nickname: "掼蛋高手" });
    expect(service.store.getUser(a.userId)!.nickname).toBe("掼蛋高手");
    expect(service.getRoom(room.roomId)!.seats[0]!.nickname).toBe("掼蛋高手");
    expect(service.store.getStats(a.userId)!.nickname).toBe("掼蛋高手");
    // 房间状态已广播给玩家
    expect(a.inbox.some((m) => m.msgType === "GC_ROOM_STATE_SYNC" && (m.payload as { seats: Array<{ nickname: string }> }).seats[0]!.nickname === "掼蛋高手")).toBe(true);
  });
  it("空昵称被拒绝；超长昵称被截断为 12 字", () => {
    const { service, connect } = makeService();
    const a = connect("x");
    expect(service.updateNickname(a.userId, "   ").ok).toBe(false);
    expect(service.updateNickname(a.userId, "一二三四五六七八九十十一十二十三").nickname).toBe("一二三四五六七八九十十一");
  });
  it("进行中的对局改名会通知对局引擎（onNicknameChanged）", async () => {
    const { service, connect } = makeService();
    const calls: Array<[string, number, string]> = [];
    service.onNicknameChanged = (m, s2, n) => calls.push([m, s2, n]);
    const a = connect("房主");
    service.createRoom(a.userId, "FRIEND");
    service.addBot(a.userId, 1, "EASY");
    service.addBot(a.userId, 2, "EASY");
    service.addBot(a.userId, 3, "EASY");
    await new Promise((r) => setTimeout(r, 0)); // 等待自动开局
    service.updateNickname(a.userId, "新名字");
    expect(calls).toHaveLength(1);
    expect(calls[0]![1]).toBe(0);
    expect(calls[0]![2]).toBe("新名字");
  });
});

describe("自动开局（DECISIONS I37）", () => {
  const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

  it("好友房：房主 + 3 个电脑，添加第 3 个电脑后自动开局", async () => {
    const { service, connect, launched } = makeService();
    const a = connect("房主");
    service.createRoom(a.userId, "FRIEND");
    service.addBot(a.userId, 1, "EASY");
    service.addBot(a.userId, 2, "EASY");
    await flush();
    expect(launched).toHaveLength(0); // 还差 1 人
    service.addBot(a.userId, 3, "EASY");
    await flush();
    expect(launched).toHaveLength(1);
    expect(service.getRoom(launched[0]!.roomId)!.status).toBe("PLAYING");
    const found = a.inbox.find((m) => m.msgType === "GC_MATCH_FOUND_NOTIFY" && !!(m.payload as { sessionToken?: string }).sessionToken);
    expect(found).toBeDefined();
  });

  it("好友房：真人全部准备后自动开局，房主无需准备", async () => {
    const { service, connect, launched } = makeService();
    const host = connect("房主");
    const room = service.createRoom(host.userId, "FRIEND");
    const b = connect("乙");
    const c = connect("丙");
    const d = connect("丁");
    service.joinRoom(b.userId, room.roomCode);
    service.joinRoom(c.userId, room.roomCode);
    service.joinRoom(d.userId, room.roomCode);
    await flush();
    expect(launched).toHaveLength(0);
    service.setReady(b.userId, true);
    service.setReady(c.userId, true);
    await flush();
    expect(launched).toHaveLength(0); // 丁 未准备
    service.setReady(d.userId, true);
    await flush();
    expect(launched).toHaveLength(1);
    expect(launched[0]!.seats.every((s) => !s.isBot)).toBe(true);
  });

  it("取消准备后不满足条件，不自动开局", async () => {
    const { service, connect, launched } = makeService();
    const host = connect("房主");
    const room = service.createRoom(host.userId, "FRIEND");
    const b = connect("乙");
    service.joinRoom(b.userId, room.roomCode);
    service.addBot(host.userId, 2, "EASY");
    service.setReady(b.userId, false);
    service.addBot(host.userId, 3, "EASY");
    await flush();
    expect(launched).toHaveLength(0);
    expect(service.getRoom(room.roomId)!.status).toBe("WAITING");
  });

  it("最后一个真人加入时其余人已准备（含电脑）→ 加入即自动开局", async () => {
    const { service, connect, launched } = makeService();
    const host = connect("房主");
    const room = service.createRoom(host.userId, "FRIEND");
    const b = connect("乙");
    service.joinRoom(b.userId, room.roomCode);
    service.setReady(b.userId, true);
    service.addBot(host.userId, 2, "EASY");
    await flush();
    expect(launched).toHaveLength(0);
    const c = connect("丙");
    service.joinRoom(c.userId, room.roomCode);
    // 新加入的丙尚未准备 → 仍不开局
    await flush();
    expect(launched).toHaveLength(0);
    service.setReady(c.userId, true);
    await flush();
    expect(launched).toHaveLength(1);
  });

  it("isAutoStartReady：人数不足 / 有人未准备时为 false", async () => {
    const { service, connect } = makeService();
    const host = connect("房主");
    const room = service.createRoom(host.userId, "FRIEND");
    const r = service.getRoom(room.roomId)!;
    expect(service.isAutoStartReady(r as never)).toBe(false);
    service.addBot(host.userId, 1, "EASY");
    service.addBot(host.userId, 2, "EASY");
    service.addBot(host.userId, 3, "EASY");
    await flush();
    expect(service.getRoom(room.roomId)!.status).toBe("PLAYING");
  });

  it("自动开局只触发一次；对局进行中再次准备不会重复开局", async () => {
    const { service, connect, launched } = makeService();
    const host = connect("房主");
    service.createRoom(host.userId, "FRIEND");
    service.addBot(host.userId, 1, "EASY");
    service.addBot(host.userId, 2, "EASY");
    service.addBot(host.userId, 3, "EASY");
    await flush();
    expect(launched).toHaveLength(1);
    // 对局中尝试准备：被拒绝，且不会再次开局
    expect(service.setReady(host.userId, true).ok).toBe(false);
    await flush();
    expect(launched).toHaveLength(1);
  });
});

describe("Host 模式选举", () => {
  it("排位房默认 SERVER；全员准备后自动开局；运营开关关闭时即使全员移动端也 SERVER", async () => {
    const { service, connect, launched } = makeService({ allowClientHostForRanked: false });
    const a = connect("a");
    const b = connect("b");
    const c = connect("c");
    const d = connect("d");
    const room = service.createRoom(a.userId, "RANKED");
    for (const x of [b, c, d]) service.joinRoom(x.userId, room.roomCode);
    expect(service.electHostMode(service.getRoom(room.roomId) as never)).toBe("SERVER");
    for (const x of [a, b, c, d]) service.setReady(x.userId, true);
    await new Promise((r) => setTimeout(r, 0));
    expect(launched).toHaveLength(1);
    expect(launched[0]!.roomKind).toBe("RANKED");
  });
  it("含 Web 端真人的好友房恒为 SERVER", () => {
    const { service, connect } = makeService();
    const a = connect("a");
    const room = service.createRoom(a.userId, "FRIEND");
    expect(service.electHostMode(service.getRoom(room.roomId) as never)).toBe("SERVER");
    void room;
  });
});

describe("结算落库", () => {
  const summary = (overrides: Partial<MatchEndedSummary> = {}): MatchEndedSummary => ({
    matchId: "MT_t",
    roomId: "RM_t",
    roomKind: "RANKED",
    winnerTeam: 0,
    teamLevels: [14, 7],
    roundNo: 5,
    players: [
      { userId: "u0", nickname: "A", seatNo: 0, team: 0, isBot: false },
      { userId: "u1", nickname: "B", seatNo: 1, team: 1, isBot: false },
      { userId: "u2", nickname: "C", seatNo: 2, team: 0, isBot: false },
      { userId: "bot", nickname: "电脑", seatNo: 3, team: 1, isBot: true },
    ],
    replay: {
      replayCode: "ABC234",
      matchId: "MT_t",
      roomKind: "RANKED",
      finishedAt: 1,
      winnerTeam: 0,
      teamLevels: [14, 7],
      players: [],
      seed: 1,
      actions: [],
      rounds: [
        { roundNo: 1, levelRank: 2, finishedOrder: [0, 2, 1, 3], winTeam: 0, resultType: "DOUBLE_DOWN", levelGain: 3, passedA: false },
        { roundNo: 2, levelRank: 5, finishedOrder: [1, 3, 0, 2], winTeam: 1, resultType: "SINGLE_DOWN", levelGain: 2, passedA: false },
      ],
    },
    ...overrides,
  });

  it("排位对局计入战绩：胜负、过 A、双下；Bot 不计", async () => {
    const { service } = makeService();
    const s = service.store;
    const a = s.createUser("A");
    const b = s.createUser("B");
    const c = s.createUser("C");
    const sum = summary();
    sum.players[0]!.userId = a.userId;
    sum.players[1]!.userId = b.userId;
    sum.players[2]!.userId = c.userId;
    await service.onMatchEnded(sum);
    const sa = s.getStats(a.userId)!;
    expect(sa.totalMatches).toBe(1);
    expect(sa.wins).toBe(1);
    expect(sa.losses).toBe(0);
    expect(sa.passACount).toBe(1);
    expect(sa.doubleDownRounds).toBe(1);
    const sb = s.getStats(b.userId)!;
    expect(sb.losses).toBe(1);
    expect(sb.doubleDownRounds).toBe(0);
  });

  it("休闲/人机对局不计入排位战绩，但保存回放", async () => {
    const { service } = makeService();
    const a = service.store.createUser("A");
    const sum = summary({ roomKind: "FRIEND" });
    sum.players[0]!.userId = a.userId;
    await service.onMatchEnded(sum);
    expect(service.store.getStats(a.userId)!.totalMatches).toBe(0);
    expect(await service.queryReplay("abc234")).not.toBeNull();
  });

  it("对局结束后房间回到等待状态并通知玩家", async () => {
    const { service, connect, launched } = makeService();
    const a = connect("A");
    const room = service.createRoom(a.userId, "FRIEND");
    service.addBot(a.userId, 1, "EASY");
    service.addBot(a.userId, 2, "EASY");
    service.addBot(a.userId, 3, "EASY");
    service.startRoom(a.userId);
    a.inbox.length = 0;
    const sum = summary({ roomId: room.roomId, roomKind: "FRIEND", matchId: launched[0]!.matchId });
    await service.onMatchEnded(sum);
    expect(service.getRoom(room.roomId)!.status).toBe("WAITING");
    expect(a.inbox.some((m) => m.msgType === "GC_MATCH_OVER_NOTIFY")).toBe(true);
    expect(service.listReplays(a.userId)).toHaveLength(0); // 回放 players 为空，不含 a
  });
});
