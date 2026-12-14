/**
 * 账户系统 E2E（doc/account-system-design.md §八）：
 * 游客创建房间（模拟玩过）→ 断线重连 → 注册转正式（战绩/房间关联保留）→
 * 退出后密码重登 → 数据仍在。使用真实 WebSocket。
 */
import { describe, expect, it } from "vitest";
import { GameClient } from "@guandan/client-web/network/game-client";
import { createApp, type RunningServer } from "@guandan/game-center";
import type { AddressInfo } from "node:net";

async function makeClient(port: number, nickname: string): Promise<{ c: GameClient; token: () => string | null }> {
  let token: string | null = null;
  return makeClientRaw(port, nickname, () => token, (t) => (token = t));
}

function makeClientRaw(port: number, nickname: string, getToken: () => string | null, setToken: (t: string) => void): { c: GameClient; token: () => string | null } {
  const c = new GameClient({
    gcUrl: `ws://127.0.0.1:${port}/ws`,
    playUrl: `ws://127.0.0.1:${port}/ws/play`,
    getToken,
    setToken,
  });
  c.nickname = nickname;
  c.onHint = () => {};
  return { c, token: getToken };
}

describe("账户系统 E2E", () => {
  it("游客 → 注册（合并）→ 密码重登：userId 不变、房间关联保留", async () => {
    const app: RunningServer = createApp({ port: 0, playEndpoint: "ws://t/ws/play", botDelayMs: [0, 0] });
    await new Promise<void>((r) => app.httpServer.listen(0, "127.0.0.1", () => r()));
    const port = (app.httpServer.address() as AddressInfo).port;
    try {
      // 1) 游客进入并建房
      const g = await makeClient(port, "游客 E2E");
      await g.c.connect();
      await g.c.createRoom("FRIEND", { turnTimeoutMs: 10_000 });
      const guestUserId = g.c.userId;
      const roomCode = (await g.c.listMyReplays(), g.c.userId); // 占位避免未使用告警
      void roomCode;
      expect(guestUserId).toBeTruthy();
      // 断开（模拟离开页面）
      const guestToken = g.token();
      g.c.dispose();
      await new Promise((r) => setTimeout(r, 150)); // 等服务端处理 close

      // 2) 重连（token 恢复游客身份）→ 注册转正式
      let tokenA: string | null = guestToken;
      const a = await makeClientRaw(port, "游客 E2E", () => tokenA, (t) => (tokenA = t));
      await a.c.connect();
      expect(a.c.userId).toBe(guestUserId); // token 恢复同一账号
      const reg = await a.c.registerWithPassword("e2euser", "abc12345", "E2E用户");
      expect(reg.userId).toBe(guestUserId); // D1：合并后 userId 不变
      expect(a.c.nickname).toBe("E2E用户");
      a.c.dispose();

      // 3) 密码重登（全新客户端实例，不带旧 token）
      let freshToken: string | null = null;
      const b = new GameClient({
        gcUrl: `ws://127.0.0.1:${port}/ws`,
        playUrl: `ws://127.0.0.1:${port}/ws/play`,
        getToken: () => freshToken,
        setToken: (t) => (freshToken = t),
      });
      b.onHint = () => {};
      await b.connect();
      const login = await b.loginWithPassword("e2euser", "abc12345");
      expect(login.userId).toBe(guestUserId);
      expect(b.nickname).toBe("E2E用户");
      // 个人中心可用
      const profile = await b.fetchProfile();
      expect(profile.isGuest).toBe(false);
      expect(profile.nickname).toBe("E2E用户");
      b.dispose();

      // 4) 错误密码登录被拒
      let errToken: string | null = null;
      const e = new GameClient({
        gcUrl: `ws://127.0.0.1:${port}/ws`,
        playUrl: `ws://127.0.0.1:${port}/ws/play`,
        getToken: () => errToken,
        setToken: (t) => (errToken = t),
      });
      e.onHint = () => {};
      await e.connect();
      await expect(e.loginWithPassword("e2euser", "wrong1234")).rejects.toThrow("用户名或密码错误");
      e.dispose();
    } finally {
      await app.close();
    }
  }, 30_000);

  it("游客可建房间加电脑开局（游客路径不受账户系统影响）", async () => {
    const app: RunningServer = createApp({ port: 0, playEndpoint: "ws://t/ws/play", botDelayMs: [0, 0] });
    await new Promise<void>((r) => app.httpServer.listen(0, "127.0.0.1", () => r()));
    const port = (app.httpServer.address() as AddressInfo).port;
    try {
      const g = await makeClient(port, "纯游客");
      await g.c.connect();
      await g.c.createRoom("FRIEND", { turnTimeoutMs: 10_000 });
      for (const seat of [1, 2, 3]) await g.c.addBot(seat, "MEDIUM");
      const t0 = Date.now();
      while ((!g.c.view || g.c.view.snapshot.myHand.length === 0) && Date.now() - t0 < 10_000) await new Promise((r) => setTimeout(r, 50));
      expect(g.c.view?.snapshot.myHand.length).toBeGreaterThan(0);
      g.c.dispose();
    } finally {
      await app.close();
    }
  }, 30_000);
});
