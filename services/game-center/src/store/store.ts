/**
 * 存储层抽象。一阶段提供内存实现；后续可替换为 PostgreSQL + Redis 实现而不改动业务代码。
 */
import type { PlayerStatsDto, ReplayRecordDto, RuleConfigDto } from "@guandan/protocol";

export interface UserRecord {
  userId: string;
  nickname: string;
  token: string;
  createdAt: number;
}

export interface MatchResultRecord {
  matchId: string;
  roomKind: "FRIEND" | "RANKED";
  ranked: boolean;
  finishedAt: number;
  winnerTeam: 0 | 1;
  teamLevels: [number, number];
  roundNo: number;
  players: Array<{ userId: string; nickname: string; seatNo: number; team: 0 | 1; isBot: boolean }>;
  replayCode: string;
}

// ==================== 账户系统（doc/account-system-design.md §三） ====================

/** 登录方式凭据（一个用户可绑定多种） */
export interface UserIdentityRecord {
  id: string;
  userId: string;
  kind: "PASSWORD" | "PHONE" | "WECHAT" | "APPLE" | "GUEST";
  /**
   * 唯一键：PASSWORD=用户名（`u:张三`）或邮箱小写（`e:a@b.c` 前缀区分）；
   * phone=E.164；wechat=unionid；apple=sub；guest=deviceId
   */
  externalId: string;
  /** 仅 PASSWORD 身份使用：scrypt 哈希 `hash:salt`，绝不存明文 */
  secretHash?: string;
  /** 脱敏展示：用户名 / 邮箱 / 138****1234 / 微信昵称 */
  display: string;
  createdAt: number;
  /** 游客合并后指向新 userId */
  mergedInto?: string;
}

/** 账号主档 */
export interface UserProfileRecord {
  userId: string;
  nickname: string;
  avatarUrl?: string;
  /** 是否仍是纯游客（无任何正式 Identity） */
  isGuest: boolean;
  createdAt: number;
  status: "ACTIVE" | "BANNED";
}

/** 会话 token（哈希后存储） */
export interface SessionRecord {
  tokenHash: string;
  userId: string;
  createdAt: number;
  expiresAt: number;
  deviceLabel?: string;
}

/** 段位记录 */
export interface RankRecord {
  userId: string;
  points: number;
  tier: "BRONZE" | "SILVER" | "GOLD" | "PLATINUM" | "DIAMOND" | "MASTER" | "GRANDMASTER";
  division: number;
  seasonId: string;
}

/** 游客合并结果 */
export interface MergeResult {
  /** 数据迁移动作的统计（用于审计日志） */
  statsTransferred: number;
  replaysTransferred: number;
  identitiesRedirected: number;
  sessionsRevoked: number;
}

export interface IStore {
  // 用户（旧接口，保留兼容现有调用方）
  createUser(nickname: string): UserRecord;
  getUserByToken(token: string): UserRecord | null;
  getUser(userId: string): UserRecord | null;
  /** 更新昵称；返回更新后的记录，用户不存在返回 null */
  updateNickname(userId: string, nickname: string): UserRecord | null;
  // 战绩
  recordMatch(result: MatchResultRecord): Promise<void>;
  getStats(userId: string): PlayerStatsDto | null;
  /** 累加双下局数（由录像流水统计后调用） */
  addDoubleDownRounds(userId: string, count: number): void;
  // 回放
  saveReplay(record: ReplayRecordDto): Promise<void>;
  getReplayByCode(code: string): ReplayRecordDto | null;
  getReplayByMatch(matchId: string): ReplayRecordDto | null;
  listRecentReplays(userId: string, limit?: number): ReplayRecordDto[];

  // ==================== 账户系统扩展 ====================

  // 身份
  createIdentity(userId: string, kind: UserIdentityRecord["kind"], externalId: string, display: string, secretHash?: string): UserIdentityRecord;
  /** 按 (kind, externalId) 查找未合并的身份；包含 mergedInto 的记录视为已废弃 */
  findIdentity(kind: UserIdentityRecord["kind"], externalId: string): UserIdentityRecord | null;
  getIdentity(identityId: string): UserIdentityRecord | null;
  listIdentities(userId: string): UserIdentityRecord[];
  removeIdentity(identityId: string): boolean;
  markIdentityMerged(identityId: string, intoUserId: string): void;
  // 账号主档
  getProfile(userId: string): UserProfileRecord | null;
  updateProfile(userId: string, patch: Partial<Pick<UserProfileRecord, "nickname" | "avatarUrl" | "status">>): UserProfileRecord | null;
  // 会话
  createSession(userId: string, tokenHash: string, expiresAt: number, deviceLabel?: string): SessionRecord;
  getSessionByTokenHash(tokenHash: string): SessionRecord | null;
  touchSession(tokenHash: string, newExpiresAt: number): void;
  revokeSession(tokenHash: string): boolean;
  revokeAllSessions(userId: string, exceptTokenHash?: string): number;
  listSessions(userId: string): SessionRecord[];
  // 合并（把 from 的业务数据指向 to；幂等）
  mergeUsers(fromUserId: string, toUserId: string): MergeResult;
  /** 使账号的旧版 tk_ token 失效（游客转正式/改密后调用；Session 表之外的历史票据） */
  clearLegacyToken(userId: string): boolean;
  // 段位
  getRank(userId: string): RankRecord | null;
  applyRankDelta(userId: string, delta: number, seasonId: string): RankRecord;
}

export class InMemoryStore implements IStore {
  private readonly users = new Map<string, UserRecord>();
  private readonly byToken = new Map<string, string>();
  private readonly stats = new Map<string, PlayerStatsDto>();
  private readonly matches: MatchResultRecord[] = [];
  private readonly replaysByCode = new Map<string, ReplayRecordDto>();
  private readonly replaysByMatch = new Map<string, ReplayRecordDto>();
  private seq = 0;

  // ---- 账户系统数据 ----
  private readonly identities = new Map<string, UserIdentityRecord>();
  /** (kind, externalId) → identityId 的唯一索引 */
  private readonly identityIndex = new Map<string, string>();
  private readonly profiles = new Map<string, UserProfileRecord>();
  private readonly sessionsByHash = new Map<string, SessionRecord>();
  private readonly ranks = new Map<string, RankRecord>();

  public createUser(nickname: string): UserRecord {
    this.seq += 1;
    const rec: UserRecord = {
      userId: `u_${this.seq}_${Math.random().toString(36).slice(2, 8)}`,
      nickname: nickname || `游客${this.seq}`,
      token: `tk_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`,
      createdAt: Date.now(),
    };
    this.users.set(rec.userId, rec);
    this.byToken.set(rec.token, rec.userId);
    this.stats.set(rec.userId, {
      userId: rec.userId,
      nickname: rec.nickname,
      totalMatches: 0,
      wins: 0,
      losses: 0,
      doubleDownRounds: 0,
      passACount: 0,
      rankedMatches: 0,
      rankedWins: 0,
    });
    // 默认建立账号主档（纯游客）
    this.profiles.set(rec.userId, {
      userId: rec.userId,
      nickname: rec.nickname,
      isGuest: true,
      createdAt: rec.createdAt,
      status: "ACTIVE",
    });
    return rec;
  }

  public getUserByToken(token: string): UserRecord | null {
    const id = this.byToken.get(token);
    return id ? (this.users.get(id) ?? null) : null;
  }

  public getUser(userId: string): UserRecord | null {
    return this.users.get(userId) ?? null;
  }

  public updateNickname(userId: string, nickname: string): UserRecord | null {
    const rec = this.users.get(userId);
    if (!rec) return null;
    rec.nickname = nickname;
    const st = this.stats.get(userId);
    if (st) st.nickname = nickname;
    const profile = this.profiles.get(userId);
    if (profile) profile.nickname = nickname;
    return rec;
  }

  public async recordMatch(result: MatchResultRecord): Promise<void> {
    this.matches.push(result);
    if (!result.ranked) return;
    for (const p of result.players) {
      if (p.isBot) continue;
      const s = this.stats.get(p.userId);
      if (!s) continue;
      s.totalMatches += 1;
      s.rankedMatches += 1;
      if (p.team === result.winnerTeam) {
        s.wins += 1;
        s.rankedWins += 1;
      } else s.losses += 1;
      if (p.team === result.winnerTeam && result.teamLevels[result.winnerTeam] >= 14) s.passACount += 1;
    }
  }

  public addDoubleDownRounds(userId: string, count: number): void {
    const s = this.stats.get(userId);
    if (s) s.doubleDownRounds += count;
  }

  public getStats(userId: string): PlayerStatsDto | null {
    const s = this.stats.get(userId);
    return s ? { ...s } : null;
  }

  public async saveReplay(record: ReplayRecordDto): Promise<void> {
    this.replaysByCode.set(record.replayCode, record);
    this.replaysByMatch.set(record.matchId, record);
  }

  public getReplayByCode(code: string): ReplayRecordDto | null {
    return this.replaysByCode.get(code) ?? null;
  }

  public getReplayByMatch(matchId: string): ReplayRecordDto | null {
    return this.replaysByMatch.get(matchId) ?? null;
  }

  public listRecentReplays(userId: string, limit = 30): ReplayRecordDto[] {
    const all = [...this.replaysByMatch.values()]
      .filter((r) => r.players.some((p) => p.userId === userId))
      .sort((a, b) => b.finishedAt - a.finishedAt);
    return all.slice(0, limit);
  }

  // ==================== 账户系统实现 ====================

  public createIdentity(userId: string, kind: UserIdentityRecord["kind"], externalId: string, display: string, secretHash?: string): UserIdentityRecord {
    this.seq += 1;
    const rec: UserIdentityRecord = {
      id: `id_${this.seq}_${Math.random().toString(36).slice(2, 8)}`,
      userId,
      kind,
      externalId,
      display,
      createdAt: Date.now(),
      ...(secretHash !== undefined ? { secretHash } : {}),
    };
    this.identities.set(rec.id, rec);
    this.identityIndex.set(`${kind}:${externalId}`, rec.id);
    // 建立正式身份后不再是纯游客
    const profile = this.profiles.get(userId);
    if (profile && kind !== "GUEST") profile.isGuest = false;
    return rec;
  }

  public findIdentity(kind: UserIdentityRecord["kind"], externalId: string): UserIdentityRecord | null {
    const id = this.identityIndex.get(`${kind}:${externalId}`);
    if (!id) return null;
    const rec = this.identities.get(id);
    // 已合并（mergedInto 存在）的身份视为废弃，不可再用于登录
    if (!rec || rec.mergedInto !== undefined) return null;
    return rec;
  }

  public getIdentity(identityId: string): UserIdentityRecord | null {
    return this.identities.get(identityId) ?? null;
  }

  public listIdentities(userId: string): UserIdentityRecord[] {
    return [...this.identities.values()]
      .filter((r) => r.userId === userId && r.mergedInto === undefined)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  public removeIdentity(identityId: string): boolean {
    const rec = this.identities.get(identityId);
    if (!rec) return false;
    this.identities.delete(identityId);
    this.identityIndex.delete(`${rec.kind}:${rec.externalId}`);
    // 若解绑了唯一正式身份，账号回到纯游客态
    const rest = this.listIdentities(rec.userId).filter((r) => r.kind !== "GUEST");
    if (rest.length === 0) {
      const profile = this.profiles.get(rec.userId);
      if (profile) profile.isGuest = true;
    }
    return true;
  }

  public markIdentityMerged(identityId: string, intoUserId: string): void {
    const rec = this.identities.get(identityId);
    if (!rec) throw new Error(`identity ${identityId} not found`);
    rec.mergedInto = intoUserId;
    this.identityIndex.delete(`${rec.kind}:${rec.externalId}`);
  }

  public getProfile(userId: string): UserProfileRecord | null {
    const p = this.profiles.get(userId);
    return p ? { ...p } : null;
  }

  public updateProfile(userId: string, patch: Partial<Pick<UserProfileRecord, "nickname" | "avatarUrl" | "status">>): UserProfileRecord | null {
    const p = this.profiles.get(userId);
    if (!p) return null;
    if (patch.nickname !== undefined) {
      p.nickname = patch.nickname;
      const rec = this.users.get(userId);
      if (rec) rec.nickname = patch.nickname;
      const st = this.stats.get(userId);
      if (st) st.nickname = patch.nickname;
    }
    if (patch.avatarUrl !== undefined) p.avatarUrl = patch.avatarUrl;
    if (patch.status !== undefined) p.status = patch.status;
    return { ...p };
  }

  public createSession(userId: string, tokenHash: string, expiresAt: number, deviceLabel?: string): SessionRecord {
    const rec: SessionRecord = {
      tokenHash,
      userId,
      createdAt: Date.now(),
      expiresAt,
      ...(deviceLabel !== undefined ? { deviceLabel } : {}),
    };
    this.sessionsByHash.set(tokenHash, rec);
    return rec;
  }

  public getSessionByTokenHash(tokenHash: string): SessionRecord | null {
    const rec = this.sessionsByHash.get(tokenHash);
    if (!rec) return null;
    return { ...rec };
  }

  public touchSession(tokenHash: string, newExpiresAt: number): void {
    const rec = this.sessionsByHash.get(tokenHash);
    if (rec) rec.expiresAt = newExpiresAt;
  }

  public revokeSession(tokenHash: string): boolean {
    return this.sessionsByHash.delete(tokenHash);
  }

  public revokeAllSessions(userId: string, exceptTokenHash?: string): number {
    let n = 0;
    for (const [hash, rec] of [...this.sessionsByHash.entries()]) {
      if (rec.userId !== userId) continue;
      if (exceptTokenHash && hash === exceptTokenHash) continue;
      this.sessionsByHash.delete(hash);
      n += 1;
    }
    return n;
  }

  public listSessions(userId: string): SessionRecord[] {
    return [...this.sessionsByHash.values()]
      .filter((r) => r.userId === userId)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  /**
   * 游客合并：把 from 的业务数据指向 to（幂等）。
   * 战绩累计、回放改指向、身份标记 merged、会话全部撤销（由调用方处理 exceptTokenHash）。
   */
  public mergeUsers(fromUserId: string, toUserId: string): MergeResult {
    if (fromUserId === toUserId) return { statsTransferred: 0, replaysTransferred: 0, identitiesRedirected: 0, sessionsRevoked: 0 };
    const fromStats = this.stats.get(fromUserId);
    const toStats = this.stats.get(toUserId);
    let statsTransferred = 0;
    if (fromStats && toStats) {
      toStats.totalMatches += fromStats.totalMatches;
      toStats.wins += fromStats.wins;
      toStats.losses += fromStats.losses;
      toStats.doubleDownRounds += fromStats.doubleDownRounds;
      toStats.passACount += fromStats.passACount;
      toStats.rankedMatches += fromStats.rankedMatches;
      toStats.rankedWins += fromStats.rankedWins;
      statsTransferred = fromStats.totalMatches;
    }
    // 回放与对局记录改指向
    let replaysTransferred = 0;
    for (const r of this.replaysByMatch.values()) {
      let changed = false;
      for (const p of r.players) {
        if (p.userId === fromUserId) {
          p.userId = toUserId;
          changed = true;
        }
      }
      if (changed) replaysTransferred += 1;
    }
    // 匹配记录改指向（用于 listRecentReplays 之外的审计）
    for (const m of this.matches) {
      for (const p of m.players) if (p.userId === fromUserId) p.userId = toUserId;
    }
    // from 名下的身份标记 merged → to
    let identitiesRedirected = 0;
    for (const identity of this.listIdentities(fromUserId)) {
      this.markIdentityMerged(identity.id, toUserId);
      identitiesRedirected += 1;
    }
    // GUEST 身份也标记
    for (const identity of [...this.identities.values()]) {
      if (identity.userId === fromUserId && identity.mergedInto === undefined) {
        this.markIdentityMerged(identity.id, toUserId);
        identitiesRedirected += 1;
      }
    }
    // 撤销 from 的全部会话（调用方可能保留当前会话）
    const sessionsRevoked = this.revokeAllSessions(fromUserId);
    // from 的账号主档标记废弃（不在接口中删除，保留审计）
    const fromProfile = this.profiles.get(fromUserId);
    if (fromProfile) fromProfile.status = "BANNED";
    // 段位合并：取分高者
    const fromRank = this.ranks.get(fromUserId);
    const toRank = this.ranks.get(toUserId);
    if (fromRank && toRank && fromRank.points > toRank.points) {
      toRank.points = fromRank.points;
      this.recomputeTier(toRank);
    } else if (fromRank && !toRank) {
      this.ranks.set(toUserId, { ...fromRank, userId: toUserId });
    }
    // 清理 from 的账号记录（防止再用旧 token 登录）
    const fromUser = this.users.get(fromUserId);
    if (fromUser) this.byToken.delete(fromUser.token);
    this.users.delete(fromUserId);
    return { statsTransferred, replaysTransferred, identitiesRedirected, sessionsRevoked };
  }

  public clearLegacyToken(userId: string): boolean {
    const rec = this.users.get(userId);
    if (!rec) return false;
    const removed = this.byToken.delete(rec.token);
    rec.token = "";
    return removed;
  }

  public getRank(userId: string): RankRecord | null {
    const r = this.ranks.get(userId);
    return r ? { ...r } : null;
  }

  public applyRankDelta(userId: string, delta: number, seasonId: string): RankRecord {
    let rank = this.ranks.get(userId);
    if (!rank) {
      rank = { userId, points: 0, tier: "BRONZE", division: 3, seasonId };
      this.ranks.set(userId, rank);
    }
    if (rank.seasonId !== seasonId) {
      // 赛季切换：分数折半
      rank.points = Math.floor(rank.points / 2);
      rank.seasonId = seasonId;
    }
    rank.points = Math.max(0, rank.points + delta);
    this.recomputeTier(rank);
    return { ...rank };
  }

  private recomputeTier(rank: RankRecord): void {
    // 青铜 0-599 白银 600-1099 黄金 1100-1599 铂金 1600-2099 钻石 2100-2599 大师 2600-3099 雀圣 3100+
    const boundaries: Array<{ tier: RankRecord["tier"]; min: number }> = [
      { tier: "BRONZE", min: 0 },
      { tier: "SILVER", min: 600 },
      { tier: "GOLD", min: 1100 },
      { tier: "PLATINUM", min: 1600 },
      { tier: "DIAMOND", min: 2100 },
      { tier: "MASTER", min: 2600 },
      { tier: "GRANDMASTER", min: 3100 },
    ];
    let tier: RankRecord["tier"] = "BRONZE";
    let base = 0;
    for (const b of boundaries) {
      if (rank.points >= b.min) {
        tier = b.tier;
        base = b.min;
      }
    }
    // 段内小级 1~3：每 200 分一级（段宽 500~600，末段无上限）
    const span = 200;
    const into = rank.points - base;
    rank.tier = tier;
    rank.division = Math.min(3, Math.max(1, Math.floor(into / span) + 1));
  }
}

export const DEFAULT_RULE_CONFIG_DTO: RuleConfigDto = {
  passAFailLimit: 3,
  turnTimeoutMs: 30_000,
  tributeTimeoutMs: 15_000,
};
