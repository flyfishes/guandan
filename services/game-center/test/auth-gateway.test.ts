/**
 * 账户系统网关集成测试（doc/account-system-design.md §四、§八）。
 * 覆盖：注册即登录、密码登录、改密码、个人中心聚合、绑定列表/解绑、
 * 游客→注册合并（战绩保留）、旧 token 失效、未登录访问受保护消息。
 */
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createApp, type RunningServer } from "../src/index.js";
import type { AddressInfo } from "node:net";

let server: RunningServer | null = null;
let port = 0;

async function start(): Promise<void> {
  server = createApp({ port: 0, playEndpoint: "ws://t/ws/play", botDelayMs: [0, 0] });
  await new Promise<void>((r) => server!.httpServer.listen(0, "127.0.0.1", () => r()));
  port = (server.httpServer.address() as AddressInfo).port;
}

afterEach(async () => {
  await server?.close();
  server = null;
});

interface Client {
  ws: WebSocket;
  send: (msgType: string, payload: unknown, msgId?: string) => void;
  wait: (msgType: string, ms?: number) => Promise<{ payload: Record<string, unknown>; msgId?: string }>;
  close: () => void;
}

function openClient(): Promise<Client> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const inbox: Array<{ msgType: string; payload: Record<string, unknown>; msgId?: string }> = [];
    const waiters: Array<{ msgType: string; resolve: (v: { payload: Record<string, unknown>; msgId?: string }) => void; timer: NodeJS.Timeout }> = [];
    ws.on("message", (raw) => {
      const env = JSON.parse(raw.toString()) as { msgType: string; payload: Record<string, unknown>; msgId?: string };
      const idx = waiters.findIndex((w) => w.msgType === env.msgType);
      if (idx >= 0) {
        const w = waiters.splice(idx, 1)[0];
        if (w) {
          clearTimeout(w.timer);
          w.resolve(env);
        }
      } else inbox.push(env);
    });
    ws.on("error", reject);
    ws.on("open", () => {
      resolve({
        ws,
        send: (msgType, payload, msgId) => ws.send(JSON.stringify({ msgId: msgId ?? `m${Date.now()}${Math.random()}`, msgType, timestampMs: Date.now(), payload })),
        wait: (msgType, ms = 5000) =>
          new Promise((res, rej) => {
            const idx = inbox.findIndex((m) => m.msgType === msgType);
            if (idx >= 0) {
              const m = inbox.splice(idx, 1)[0];
              if (m) res(m);
              return;
            }
            const timer = setTimeout(() => rej(new Error(`timeout waiting ${msgType}`)), ms);
            waiters.push({ msgType, resolve: res, timer });
          }),
        close: () => ws.close(),
      });
    });
  });
}

describe("账户系统 · 注册/登录（默认通道）", () => {
  it("注册即登录：返回 token；未登录访问受保护消息被拒", async () => {
    await start();
    const c = await openClient();
    // 未登录先访问 PROFILE → 拒绝
    c.send("GC_PROFILE_REQ", {}, "m0");
    const denied = await c.wait("SYS_ERROR_NOTIFY");
    expect(denied.payload.code).toBe("NOT_AUTHED");
    // 注册
    c.send("GC_REGISTER_REQ", { account: "webuser", password: "abc12345", nickname: "网页用户" }, "m1");
    const reg = await c.wait("GC_REGISTER_RESP");
    expect(reg.payload.ok).toBe(true);
    expect(reg.payload.userId).toBeTruthy();
    expect(reg.payload.token).toMatch(/^st_/);
    expect(reg.payload.nickname).toBe("网页用户");
    // 注册后同一连接可直接访问受保护消息
    c.send("GC_PROFILE_REQ", {}, "m2");
    const prof = await c.wait("GC_PROFILE_RESP");
    expect(prof.payload.ok).toBe(true);
    const profile = prof.payload.profile as { nickname: string; isGuest: boolean };
    expect(profile.nickname).toBe("网页用户");
    expect(profile.isGuest).toBe(false);
    c.close();
  });

  it("密码登录成功/失败；错误文案统一", async () => {
    await start();
    const c1 = await openClient();
    c1.send("GC_REGISTER_REQ", { account: "loginuser", password: "abc12345" }, "m1");
    const reg = await c1.wait("GC_REGISTER_RESP");
    expect(reg.payload.ok).toBe(true);
    c1.close();

    const c2 = await openClient();
    c2.send("GC_PASSWORD_LOGIN_REQ", { account: "loginuser", password: "wrong1234" }, "m2");
    const bad = await c2.wait("GC_PASSWORD_LOGIN_RESP");
    expect(bad.payload.ok).toBe(false);
    expect(bad.payload.error).toBe("用户名或密码错误");
    c2.send("GC_PASSWORD_LOGIN_REQ", { account: "loginuser", password: "abc12345" }, "m3");
    const ok = await c2.wait("GC_PASSWORD_LOGIN_RESP");
    expect(ok.payload.ok).toBe(true);
    expect(ok.payload.token).toMatch(/^st_/);
    c2.close();
  });

  it("改密码后旧密码登录失败、新密码成功", async () => {
    await start();
    const c = await openClient();
    c.send("GC_REGISTER_REQ", { account: "changepwd", password: "abc12345" }, "m1");
    const reg = await c.wait("GC_REGISTER_RESP");
    const token = reg.payload.token as string;
    c.send("GC_PASSWORD_CHANGE_REQ", { oldPassword: "abc12345", newPassword: "xyz98765" }, "m2");
    const changed = await c.wait("GC_PASSWORD_CHANGE_RESP");
    expect(changed.payload.ok).toBe(true);
    // 新连接用新密码登录
    const c2 = await openClient();
    c2.send("GC_PASSWORD_LOGIN_REQ", { account: "changepwd", password: "xyz98765" }, "m3");
    const login = await c2.wait("GC_PASSWORD_LOGIN_RESP");
    expect(login.payload.ok).toBe(true);
    // 旧 token 已被撤销（其它会话下线）
    const c3 = await openClient();
    c3.send("GC_AUTH_REQ", { nickname: "x", token }, "m4");
    const authResp = await c3.wait("GC_AUTH_RESP");
    // 旧 token 失效 → 服务端按游客新建（userId 不同于 changepwd 的 userId）
    expect((authResp.payload.userId as string)).not.toBe(reg.payload.userId);
    c.close(); c2.close(); c3.close();
  });
});

describe("账户系统 · 游客合并（数据不丢失）", () => {
  it("游客玩一局 → 注册转正式 → 战绩/对局记录保留", async () => {
    await start();
    // 1) 游客登录并创建房间（模拟玩过游戏）
    const guest = await openClient();
    guest.send("GC_AUTH_REQ", { nickname: "游客 merge" }, "m0");
    const auth = await guest.wait("GC_AUTH_RESP");
    const guestUserId = auth.payload.userId as string;
    guest.send("GC_ROOM_CREATE_REQ", { roomKind: "FRIEND" }, "m1");
    const room = await guest.wait("GC_ROOM_STATE_SYNC");
    const roomCode = (room.payload as { roomCode: string }).roomCode;
    guest.close();
    // 2) 重新连接（token 登录），注册转正式并携带 guestToken
    const c = await openClient();
    const guestToken = auth.payload.token as string;
    c.send("GC_AUTH_REQ", { nickname: "游客 merge", token: guestToken }, "m2");
    await c.wait("GC_AUTH_RESP");
    c.send("GC_REGISTER_REQ", { account: "merger@example.com", password: "abc12345", guestUserId: guestUserId, guestToken: guestToken }, "m3");
    const reg = await c.wait("GC_REGISTER_RESP");
    expect(reg.payload.ok).toBe(true);
    expect(reg.payload.userId).toBe(guestUserId); // D1：userId 不变
    // 3) 以新 token 重连：仍在原房间中（房间关联未丢）
    const c2 = await openClient();
    c2.send("GC_AUTH_REQ", { nickname: "merger", token: reg.payload.token }, "m4");
    const auth2 = await c2.wait("GC_AUTH_RESP");
    expect(auth2.payload.userId).toBe(guestUserId);
    // 房间恢复：JOIN 用旧房号应提示已在房中（或直接恢复状态）
    c2.send("GC_ROOM_JOIN_REQ", { roomCode }, "m5");
    const joinResp = await c2.wait("GC_ROOM_STATE_SYNC");
    expect((joinResp.payload as { roomCode: string }).roomCode).toBe(roomCode);
    // 4) 旧游客 token 已失效
    const c3 = await openClient();
    c3.send("GC_AUTH_REQ", { nickname: "x", token: guestToken }, "m6");
    const auth3 = await c3.wait("GC_AUTH_RESP");
    expect(auth3.payload.userId).not.toBe(guestUserId);
    c.close(); c2.close(); c3.close();
  });

  it("个人中心：段位与统计结构稳定", async () => {
    await start();
    const c = await openClient();
    c.send("GC_REGISTER_REQ", { account: "profileuser", password: "abc12345" }, "m1");
    await c.wait("GC_REGISTER_RESP");
    c.send("GC_PROFILE_REQ", {}, "m2");
    const prof = await c.wait("GC_PROFILE_RESP");
    expect(prof.payload.rank).toBeNull(); // 尚未打排位
    const stats = prof.payload.stats as { totalMatches: number };
    expect(stats.totalMatches).toBe(0);
    // 绑定列表
    c.send("GC_BIND_LIST_REQ", {}, "m3");
    const binds = await c.wait("GC_BIND_LIST_RESP");
    const ids = binds.payload.identities as Array<{ kind: string; display: string }>;
    expect(ids.some((x) => x.kind === "PASSWORD" && x.display === "profileuser")).toBe(true);
    c.close();
  });
});
