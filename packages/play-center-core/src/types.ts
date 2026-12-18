/**
 * Play Center 核心类型定义（与 doc/playCenter-State-machine.md 对齐）
 */

/** 花色：0 方片 1 梅花 2 红桃 3 黑桃 4 王 */
export type Suit = 0 | 1 | 2 | 3 | 4;

export interface Card {
  /** 0..107 两副牌唯一标识 */
  id: number;
  suit: Suit;
  /** 2..13(2..K), 14(A), 15(小王), 16(大王) */
  rank: number;
  /** 当前级牌逻辑权重：普通 2..14，级牌 15，小王 16，大王 17 */
  weight: number;
  /** 是否为当前级别红桃“逢人配” */
  isWild: boolean;
}

export type PatternType =
  | "INVALID"
  | "SINGLE"
  | "PAIR"
  | "TRIPLE"
  | "FULL_HOUSE"
  | "STRAIGHT"
  | "TRIPLE_PAIR"
  | "STEEL_PLATE"
  | "BOMB_4"
  | "BOMB_5"
  | "STRAIGHT_FLUSH"
  | "BOMB_6"
  | "BOMB_7"
  | "BOMB_8_PLUS"
  | "KING_BOMB";

export interface HandPattern {
  type: PatternType;
  mainWeight: number;
  length: number;
  cards: Card[];
}

export type MatchState = "MATCH_IDLE" | "MATCH_ACTIVE" | "MATCH_MIGRATING" | "MATCH_ENDED";

export type RoundState =
  | "R_INIT"
  | "R_DEALING"
  | "R_TRIBUTE_CHECK"
  | "R_TRIBUTE_WAIT"
  | "R_RETURN_TRIBUTE_WAIT"
  | "R_PLAYING"
  | "R_ROUND_SETTLING"
  | "R_ROUND_OVER";

export type HostMode = "SERVER" | "CLIENT_P2P" | "LOCAL_OFFLINE";

export type BotDifficulty = "EASY" | "MEDIUM" | "MASTER";

export type TributeMode = "NONE" | "SINGLE" | "DOUBLE" | "ANTI_TRIBUTE";

export type Team = 0 | 1;

export interface SeatMeta {
  seatNo: number;
  userId: string;
  nickname: string;
  team: Team;
  isBot: boolean;
  botDifficulty: BotDifficulty;
  /** 是否处于托管状态（断线/超时/主动托管） */
  isHostage: boolean;
  timeoutCount: number;
  isOnline: boolean;
  /** 个人段位（仅排位局；供快照展示） */
  rankTier?: "BRONZE" | "SILVER" | "GOLD" | "PLATINUM" | "DIAMOND" | "MASTER" | "GRANDMASTER" | null;
}

export interface TributeTask {
  fromSeat: number;
  toSeat: number | null;
  tributedCard: Card | null;
  returnedCard: Card | null;
  eligibleTributeIds: number[];
}

export type RoundResultType = "DOUBLE_DOWN" | "SINGLE_DOWN" | "LAST_PLACE_WIN";

export interface RoundSettlement {
  roundNo: number;
  settlementTime: number;
  levelRank: number;
  finishedOrder: number[];
  winTeam: Team;
  resultType: RoundResultType;
  levelGain: number;
  passedA: boolean;
  matchWinnerTeam: Team | null;
  nextTeamLevels: [number, number];
  nextAttackTeam: Team;
  /** 打 A 队伍头游+末游时累计的失败次数（用于罚降判定） */
  failACountAfter: [number, number];
}

export interface GameEvent {
  seqNo: number;
  kind:
    | "ROUND_STARTED"
    | "DEAL_DONE"
    | "TRIBUTE_REQUIRED"
    | "TRIBUTE_SUBMITTED"
    | "RETURN_REQUIRED"
    | "RETURN_SUBMITTED"
    | "ANTI_TRIBUTE"
    | "PLAYED"
    | "PASSED"
    | "TIMEOUT"
    | "TURN_CHANGED"
    | "JIEFENG"
    | "HOSTAGE_CHANGED"
    | "NICKNAME_CHANGED"
    | "ROUND_SETTLED"
    | "MATCH_ENDED"
    | "REJECTED";
  seatNo?: number;
  payload?: unknown;
}

export interface MatchContext {
  matchId: string;
  roomId: string;
  roomKind: "FRIEND" | "RANKED";
  hostMode: HostMode;
  epoch: number;
  seqNo: number;
  roundNo: number;
  teamLevels: [number, number];
  attackTeam: Team | null;
  failACount: [number, number];
  matchState: MatchState;
  roundState: RoundState;
  levelRank: number;
  hands: Record<number, Card[]>;
  finishedOrder: number[];
  currentTurnSeat: number;
  turnSeq: number;
  /** 当前操作截止时间戳（由 Host 时钟计算；迁移时用于换算剩余时间） */
  turnDeadlineMs: number | null;
  lastTrickWinnerSeat: number | null;
  lastTrickPattern: HandPattern | null;
  consecutivePasses: number;
  /** 本轮已选择“不出”的座位（用于 UI 气泡与接风判定） */
  passedSeats: number[];
  /** 各家最近一次主动出牌的牌型类型（MASTER AI 用于识别队友“送牌信号”） */
  lastPlayedTypeBySeat: Record<number, string | undefined>;
  /** 本局已出的明牌（记牌器与录像用） */
  playedCards: Card[];
  tributeMode: TributeMode;
  tributeTasks: TributeTask[];
  seatMeta: Record<number, SeatMeta>;
  lastSettlement: RoundSettlement | null;
  matchWinnerTeam: Team | null;
  /** 本场洗牌种子（用于录像回放） */
  seed: number;
  logs: string[];
}

export interface RuleConfig {
  /** 过 A 连续失败 N 次降回 2；null 表示关闭罚则 */
  passAFailLimit: number | null;
  /** 单手出牌时限（毫秒） */
  turnTimeoutMs: number;
  /** 进贡/还贡时限（毫秒） */
  tributeTimeoutMs: number;
  /**
   * 连续超时自动托管阈值：>0 表示连续超时该次数后自动托管；0 表示关闭（超时仅由 Bot 代打本手，不托管）
   */
  autoHostageTimeoutCount: number;
}

export const DEFAULT_RULE_CONFIG: RuleConfig = {
  passAFailLimit: 3,
  turnTimeoutMs: 30_000,
  tributeTimeoutMs: 15_000,
  autoHostageTimeoutCount: 0,
};

/** 好友房可配置范围（与 prd.md 局规表一致） */
export const RULE_LIMITS = {
  passAFailLimit: { min: 1, max: 10, off: null } as const,
  turnTimeoutMs: { min: 10_000, max: 60_000, default: 30_000 } as const,
  tributeTimeoutMs: { min: 10_000, max: 30_000, default: 15_000 } as const,
};

export type MatchEvent =
  | { type: "EVT_START_MATCH"; firstLeaderSeat: number; seed?: number }
  | { type: "EVT_START_NEXT_ROUND"; requesterSeat?: number; seed?: number }
  | { type: "EVT_SUBMIT_TRIBUTE"; seatNo: number; cardId: number; turnSeq: number }
  | { type: "EVT_SUBMIT_RETURN_TRIBUTE"; seatNo: number; cardId: number; turnSeq: number }
  | { type: "EVT_PLAY_CARDS"; seatNo: number; cardIds: number[]; turnSeq: number }
  | { type: "EVT_PASS_TURN"; seatNo: number; turnSeq: number }
  | { type: "EVT_TURN_TIMEOUT"; seatNo: number; turnSeq: number }
  | { type: "EVT_BOT_STEP"; seatNo: number }
  | { type: "EVT_TOGGLE_HOSTAGE"; seatNo: number; enable: boolean; byPlayer?: boolean }
  | { type: "EVT_SET_ONLINE"; seatNo: number; isOnline: boolean }
  | { type: "EVT_SET_NICKNAME"; seatNo: number; nickname: string }
  | { type: "EVT_HOST_LOST" }
  | { type: "EVT_MIGRATE_OK"; snapshot: MatchContext };

export interface DispatchResult {
  ok: boolean;
  error?: string;
  errorCode?: string;
  events: GameEvent[];
}

export interface SeatConfig {
  userId: string;
  nickname?: string;
  isBot: boolean;
  difficulty?: BotDifficulty;
  /** 个人段位（仅排位局；休闲局 null/undefined） */
  rankTier?: "BRONZE" | "SILVER" | "GOLD" | "PLATINUM" | "DIAMOND" | "MASTER" | "GRANDMASTER" | null;
}
