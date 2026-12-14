import { describe, expect, it } from "vitest";
import { InMemoryStore } from "../src/store/store.js";
import { AuthService, GENERIC_LOGIN_ERROR } from "../src/auth/auth-service.js";
import { classifyAccount, hashPassword, validatePasswordStrength, verifyPassword } from "../src/auth/password.js";
import { TokenService, hashToken } from "../src/auth/token-service.js";

describe("密码哈希与校验", () => {
  it("哈希-校验往返正确；错误密码拒绝", async () => {
    const h = await hashPassword("abc12345");
    expect(h).toMatch(/^[0-9a-f]+:[0-9a-f]+$/);
    expect(await verifyPassword("abc12345", h)).toBe(true);
    expect(await verifyPassword("wrong123", h)).toBe(false);
  });

  it("每次哈希盐不同（同密码不同哈希）", async () => {
    expect(await hashPassword("abc12345")).not.toBe(await hashPassword("abc12345"));
  });

  it("强度校验：太短/无字母/无数字均拒绝；合法通过", () => {
    expect(validatePasswordStrength("1234567").ok).toBe(false);
    expect(validatePasswordStrength("abcdefgh").ok).toBe(false);
    expect(validatePasswordStrength("12345678").ok).toBe(false);
    expect(validatePasswordStrength("abc12345").ok).toBe(true);
  });
});

describe("账号标识分类", () => {
  it("以 @ 判定邮箱；用户名规则 2~16 位字母数字下划线", () => {
    expect(classifyAccount("user_01")).toEqual({ type: "USERNAME", normalized: "user_01" });
    const email = classifyAccount("A@B.co");
    expect(email).toEqual({ type: "EMAIL", normalized: "a@b.co" }); // 大小写归一
    expect(classifyAccount("x")).toBeNull(); // 太短
    expect(classifyAccount("bad name")).toBeNull();
    expect(classifyAccount("bad@")).toBeNull();
  });
});

describe("注册与登录（默认通道，doc/account-system-design.md §2.2）", () => {
  it("注册即登录：返回 userId/token/nickname，且建立 PASSWORD 身份与主档", async () => {
    const store = new InMemoryStore();
    const svc = new AuthService(store);
    const r = await svc.register({ account: "alice", password: "abc12345", nickname: "爱丽丝" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.isNew).toBe(true);
    expect(r.nickname).toBe("爱丽丝");
    const identity = store.findIdentity("PASSWORD", "u:alice");
    expect(identity?.userId).toBe(r.userId);
    expect(identity?.secretHash).toBeDefined();
    const profile = store.getProfile(r.userId);
    expect(profile?.isGuest).toBe(false);
    // token 可校验
    expect(svc.validateToken(r.token)?.userId).toBe(r.userId);
  });

  it("邮箱注册与邮箱登录互通（大小写归一）", async () => {
    const store = new InMemoryStore();
    const svc = new AuthService(store);
    const r = await svc.register({ account: "Bob@Example.COM", password: "abc12345" });
    expect(r.ok).toBe(true);
    const login = await svc.loginWithPassword("bob@example.com", "abc12345");
    expect(login.ok).toBe(true);
    if (login.ok && r.ok) expect(login.userId).toBe(r.userId);
  });

  it("重复注册被拒绝；密码错误登录失败且文案统一（防枚举）", async () => {
    const store = new InMemoryStore();
    const svc = new AuthService(store);
    await svc.register({ account: "carol", password: "abc12345" });
    const dup = await svc.register({ account: "carol", password: "xyz98765" });
    expect(dup.ok).toBe(false);
    if (dup.ok) throw new Error('expected failure');
    expect(dup.error).toContain("已被占用");
    const bad = await svc.loginWithPassword("carol", "wrong1234");
    expect(bad.ok).toBe(false);
    if (bad.ok) throw new Error('expected failure');
    expect(bad.error).toBe(GENERIC_LOGIN_ERROR);
    // 不存在的账号同样文案
    const ghost = await svc.loginWithPassword("ghost", "wrong1234");
    expect(ghost.ok).toBe(false);
    if (ghost.ok) throw new Error('expected failure');
    expect(ghost.error).toBe(GENERIC_LOGIN_ERROR);
  });

  it("弱密码注册被拒绝并给出原因", async () => {
    const svc = new AuthService(new InMemoryStore());
    const r = await svc.register({ account: "dave", password: "short" });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected failure');
    expect(r.error).toContain("长度");
  });

  it("连续失败 5 次锁定 15 分钟", async () => {
    const store = new InMemoryStore();
    const svc = new AuthService(store);
    await svc.register({ account: "erin", password: "abc12345" });
    for (let i = 0; i < 5; i++) await svc.loginWithPassword("erin", "wrong1234");
    const locked = await svc.loginWithPassword("erin", "abc12345"); // 即使密码正确也锁
    expect(locked.ok).toBe(false);
    if (locked.ok) throw new Error('expected failure');
    expect(locked.error).toContain("锁定");
  });

  it("改密码：旧密码校验、新密码强度、其它会话被撤销", async () => {
    const store = new InMemoryStore();
    const svc = new AuthService(store);
    const r1 = await svc.register({ account: "frank", password: "abc12345" });
    if (!r1.ok) throw new Error("register failed");
    const s2 = svc.tokenService.issue(r1.userId);
    const bad = await svc.changePassword(r1.userId, "wrong1234", "xyz98765", r1.token);
    expect(bad.ok).toBe(false);
    const ok = await svc.changePassword(r1.userId, "abc12345", "xyz98765", r1.token);
    expect(ok.ok).toBe(true);
    // 旧密码不再可用
    expect((await svc.loginWithPassword("frank", "abc12345")).ok).toBe(false);
    expect((await svc.loginWithPassword("frank", "xyz98765")).ok).toBe(true);
    // 其它会话被撤销，当前会话仍有效
    expect(svc.validateToken(r1.token)).not.toBeNull();
    expect(svc.validateToken(s2.token)).toBeNull();
  });
});

describe("游客合并（doc/account-system-design.md §2.3）", () => {
  it("游客带 guestUserId 注册：userId 不变、战绩与回放并入、旧会话失效", async () => {
    const store = new InMemoryStore();
    // 先按旧流程建游客并产生数据
    const guest = store.createUser("游客甲");
    await store.recordMatch({
      matchId: "m1", roomKind: "RANKED", ranked: true, finishedAt: Date.now(),
      winnerTeam: 0, teamLevels: [3, 2], roundNo: 2,
      players: [{ userId: guest.userId, nickname: "游客甲", seatNo: 0, team: 0, isBot: false }],
      replayCode: "RC0001",
    });
    await store.saveReplay({
      replayCode: "RC0001", matchId: "m1", roomKind: "RANKED", finishedAt: Date.now(),
      winnerTeam: 0, teamLevels: [3, 2], seed: 1,
      players: [{ userId: guest.userId, nickname: "游客甲", seatNo: 0, team: 0, isBot: false }],
      actions: [], rounds: [],
    });
    const svc = new AuthService(store);
    const beforeStats = store.getStats(guest.userId)!;
    expect(beforeStats.totalMatches).toBe(1);
    const r = await svc.register({ account: "grace", password: "abc12345", guestUserId: guest.userId, guestToken: guest.token });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // D1：userId 不变
    expect(r.userId).toBe(guest.userId);
    // 战绩保留（并入原账号）
    expect(store.getStats(r.userId)!.totalMatches).toBe(1);
    // 回放改指向
    const replay = store.getReplayByCode("RC0001");
    expect(replay?.players[0]!.userId).toBe(r.userId);
    // 正式身份建立
    expect(store.findIdentity("PASSWORD", "u:grace")?.userId).toBe(r.userId);
    // 旧游客 token 失效（新体系），新 token 有效
    expect(svc.validateToken(guest.token)).toBeNull();
    expect(svc.validateToken(r.token)).not.toBeNull();
  });

  it("guestUserId 非游客（已是正式账号）时拒绝，防抢占绑定", async () => {
    const store = new InMemoryStore();
    const svc = new AuthService(store);
    const first = await svc.register({ account: "hana", password: "abc12345" });
    if (!first.ok) throw new Error("failed");
    const r = await svc.register({ account: "ivan", password: "abc12345", guestUserId: first.userId });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected failure');
    expect(r.error).toContain("不是游客");
  });

  it("mergeUsers 幂等：重复合并不产生二次迁移", async () => {
    const store = new InMemoryStore();
    const from = store.createUser("游客乙");
    const to = store.createUser("游客丙");
    const first = store.mergeUsers(from.userId, to.userId);
    expect(first.statsTransferred).toBe(0); // 无战绩
    expect(store.getProfile(from.userId)?.status).toBe("BANNED");
    const second = store.mergeUsers(from.userId, to.userId);
    expect(second.identitiesRedirected).toBe(0);
    expect(second.sessionsRevoked).toBe(0);
  });
});

describe("绑定与解绑（登录态）", () => {
  it("给游客账号补绑密码；解绑需保留至少一种正式方式", async () => {
    const store = new InMemoryStore();
    const svc = new AuthService(store);
    const guest = store.createUser("游客丙");
    const bind = await svc.bindPassword(guest.userId, "kate", "abc12345");
    expect(bind.ok).toBe(true);
    expect(store.getProfile(guest.userId)?.isGuest).toBe(false);
    const list = svc.listIdentities(guest.userId);
    expect(list.some((x) => x.kind === "PASSWORD" && x.display === "kate")).toBe(true);
    // 仅剩一种正式方式 → 不允许解绑
    const passwordIdentity = list.find((x) => x.kind === "PASSWORD")!;
    const unbind = svc.unbind(guest.userId, passwordIdentity.id);
    expect(unbind.ok).toBe(false);
    // 再绑一个邮箱后可以解绑第一个
    await svc.bindPassword(guest.userId, "kate@example.com", "abc12345");
    const after = svc.listIdentities(guest.userId);
    const unbind2 = svc.unbind(guest.userId, after.find((x) => x.kind === "PASSWORD" && x.display === "kate")!.id);
    expect(unbind2.ok).toBe(true);
    expect((await svc.loginWithPassword("kate@example.com", "abc12345")).ok).toBe(true);
  });

  it("绑定已占用的用户名被拒绝", async () => {
    const store = new InMemoryStore();
    const svc = new AuthService(store);
    await svc.register({ account: "lena", password: "abc12345" });
    const guest = store.createUser("游客丁");
    const r = await svc.bindPassword(guest.userId, "lena", "abc12345");
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected failure');
    expect(r.error).toContain("已被其它账号使用");
  });
});

describe("会话服务（doc/account-system-design.md §安全要点 2）", () => {
  it("token 明文可校验；存储仅哈希", () => {
    const store = new InMemoryStore();
    const ts = new TokenService(store);
    const { token, record } = ts.issue("u_x");
    expect(store.getSessionByTokenHash(hashToken(token))?.userId).toBe("u_x");
    // 明文不出现在存储键中
    expect(record.tokenHash).not.toBe(token);
    expect(ts.validate(token)?.userId).toBe("u_x");
    expect(ts.validate("st_forged")).toBeNull();
  });

  it("撤销单端与全部（保留当前）", () => {
    const store = new InMemoryStore();
    const ts = new TokenService(store);
    const a = ts.issue("u_x");
    const b = ts.issue("u_x");
    expect(ts.revokeAll("u_x", a.token)).toBe(1);
    expect(ts.validate(a.token)).not.toBeNull();
    expect(ts.validate(b.token)).toBeNull();
  });

  it("滑动续期：剩余不足 2 天时续到 7 天", () => {
    const store = new InMemoryStore();
    const ts = new TokenService(store);
    const { token, record } = ts.issue("u_x");
    // 人为把过期时间压到 1 天后
    store.touchSession(record.tokenHash, Date.now() + 24 * 60 * 60_000);
    const v = ts.validate(token)!;
    expect(v.expiresAt - Date.now()).toBeGreaterThan(6 * 24 * 60 * 60_000);
  });
});

describe("段位（doc/account-system-design.md §七）", () => {
  it("积分落库与升级边界；负分保底 0", async () => {
    const { RankService, currentSeasonId } = await import("../src/rank/rank-service.js");
    const store = new InMemoryStore();
    const svc = new RankService(store);
    const user = store.createUser("段位测试");
    const season = currentSeasonId();
    // 两次胜利：25×2（定级赛×2）+ 双下 5 → 55×2=110? 逐次计算：
    // 第 1 场（定级）：胜 25×2 + 双下5 = 55 → 55 分
    await svc.applyForMatch({ ranked: true, winnerTeam: 0, hadDoubleDown: true, passedA: false, players: [{ userId: user.userId, team: 0, isBot: false }] }, season);
    expect(store.getRank(user.userId)!.points).toBe(55);
    // 第 2 场（定级）：胜 25×2 = 50 → 105
    await svc.applyForMatch({ ranked: true, winnerTeam: 0, hadDoubleDown: false, passedA: false, players: [{ userId: user.userId, team: 0, isBot: false }] }, season);
    expect(store.getRank(user.userId)!.points).toBe(105);
    // 失败（定级赛结束与否取决于 rankedMatches 累计——recordMatch 未调用则仍为 0，保持 ×2）
    await svc.applyForMatch({ ranked: true, winnerTeam: 1, hadDoubleDown: false, passedA: false, players: [{ userId: user.userId, team: 0, isBot: false }] }, season);
    expect(store.getRank(user.userId)!.points).toBe(105 - 30);
    // 休闲局不计分
    await svc.applyForMatch({ ranked: false, winnerTeam: 0, hadDoubleDown: false, passedA: false, players: [{ userId: user.userId, team: 0, isBot: false }] }, season);
    expect(store.getRank(user.userId)!.points).toBe(75);
    // 负分保底
    const store2 = new InMemoryStore();
    const svc2 = new RankService(store2);
    const u2 = store2.createUser("保底");
    await svc2.applyForMatch({ ranked: true, winnerTeam: 1, hadDoubleDown: false, passedA: false, players: [{ userId: u2.userId, team: 0, isBot: false }] }, season);
    expect(store2.getRank(u2.userId)!.points).toBe(0);
  });

  it("段位阶梯：600 分白银、3100 分雀圣", async () => {
    const store = new InMemoryStore();
    const u = store.createUser("阶梯");
    store.applyRankDelta(u.userId, 600, "S1");
    expect(store.getRank(u.userId)!.tier).toBe("SILVER");
    const r = store.applyRankDelta(u.userId, 2500, "S1");
    expect(r.tier).toBe("GRANDMASTER");
    // 雀圣为顶级无上限，段内小级恒为 1
    expect(r.division).toBe(1);
    // 800 分（白银段内 600+200）→ 小级 2
    const store2 = new InMemoryStore();
    const u2 = store2.createUser("阶梯2");
    const r2 = store2.applyRankDelta(u2.userId, 800, "S1");
    expect(r2.tier).toBe("SILVER");
    expect(r2.division).toBe(2);
  });

  it("赛季切换分数折半", () => {
    const store = new InMemoryStore();
    const u = store.createUser("赛季");
    store.applyRankDelta(u.userId, 1000, "S1");
    const r = store.applyRankDelta(u.userId, 10, "S2");
    expect(r.points).toBe(510);
    expect(r.seasonId).toBe("S2");
  });
});
