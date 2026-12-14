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

export interface IStore {
  // 用户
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
}

export class InMemoryStore implements IStore {
  private readonly users = new Map<string, UserRecord>();
  private readonly byToken = new Map<string, string>();
  private readonly stats = new Map<string, PlayerStatsDto>();
  private readonly matches: MatchResultRecord[] = [];
  private readonly replaysByCode = new Map<string, ReplayRecordDto>();
  private readonly replaysByMatch = new Map<string, ReplayRecordDto>();
  private seq = 0;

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
      // 过 A 次数：胜方队伍过 A
      if (p.team === result.winnerTeam && result.teamLevels[result.winnerTeam] >= 14) s.passACount += 1;
    }
  }

  /** 从录像流水中统计双下局数（由 Game Center 在录像保存时调用） */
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

  public get matchCount(): number {
    return this.matches.length;
  }
}

export const DEFAULT_RULE_CONFIG_DTO: RuleConfigDto = {
  passAFailLimit: 3,
  turnTimeoutMs: 30_000,
  tributeTimeoutMs: 15_000,
};
