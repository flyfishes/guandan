/**
 * 段位计算（doc/account-system-design.md §七）。
 * 排位：胜 +25 / 负 −15；双下 +5；过 A +10；负分保底 0；前 10 场定级赛 ×2。
 * 赛季切换时分数折半（在 store.applyRankDelta 内处理）。
 */
import type { IStore } from "../store/store.js";

/** 定级赛场数：前 10 场排位分 ×2 */
export const PLACEMENT_MATCHES = 10;

export interface RankDelta {
  userId: string;
  delta: number;
  breakdown: Array<{ item: string; points: number }>;
}

export class RankService {
  public constructor(private readonly store: IStore) {}

  /** 对局（整场）结束后计算段位分变化并落库。仅排位局有效。 */
  public async applyForMatch(
    params: {
      ranked: boolean;
      winnerTeam: 0 | 1;
      /** 整场是否出现过双下局（按局统计自录像 rounds） */
      hadDoubleDown: boolean;
      /** 胜方是否过 A */
      passedA: boolean;
      players: Array<{ userId: string; team: 0 | 1; isBot: boolean }>;
    },
    seasonId: string,
  ): Promise<RankDelta[]> {
    if (!params.ranked) return [];
    const out: RankDelta[] = [];
    for (const p of params.players) {
      if (p.isBot) continue;
      const stats = this.store.getStats(p.userId);
      if (!stats) continue;
      const isPlacement = stats.rankedMatches <= PLACEMENT_MATCHES;
      const mult = isPlacement ? 2 : 1;
      const won = p.team === params.winnerTeam;
      const breakdown: RankDelta["breakdown"] = [];
      let delta = 0;
      if (won) {
        delta += 25 * mult;
        breakdown.push({ item: `胜利${isPlacement ? "（定级赛 ×2）" : ""}`, points: 25 * mult });
      } else {
        delta -= 15 * mult;
        breakdown.push({ item: `失败${isPlacement ? "（定级赛 ×2）" : ""}`, points: -15 * mult });
      }
      if (won && params.hadDoubleDown) {
        delta += 5;
        breakdown.push({ item: "双下", points: 5 });
      }
      if (won && params.passedA) {
        delta += 10;
        breakdown.push({ item: "过 A", points: 10 });
      }
      const rank = this.store.applyRankDelta(p.userId, delta, seasonId);
      out.push({ userId: p.userId, delta, breakdown });
      void rank;
    }
    return out;
  }
}

/** 段位中文名 */
export const TIER_NAMES: Record<string, string> = {
  BRONZE: "青铜",
  SILVER: "白银",
  GOLD: "黄金",
  PLATINUM: "铂金",
  DIAMOND: "钻石",
  MASTER: "大师",
  GRANDMASTER: "雀圣",
};

/** 当前赛季 ID（按月划分） */
export function currentSeasonId(now = new Date()): string {
  return `S${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}
