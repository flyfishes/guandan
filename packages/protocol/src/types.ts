/**
 * 掼蛋平台通信协议（guandan.net.v1）
 *
 * 对应 doc/arch-net.md。本阶段使用 JSON 编码（联调约定），消息类型枚举与
 * Protobuf 定义保持一致，后续切换 Protobuf 时仅需替换 codec 实现。
 */

// ==================== 消息类型枚举 ====================

/** 与 arch-net.md `MsgType` 一一对应；一阶段使用字符串形式的类型名便于 JSON 联调 */
export const MsgType = {
  // --- Game Center 信令与房间 ---
  GC_AUTH_REQ: "GC_AUTH_REQ",
  GC_AUTH_RESP: "GC_AUTH_RESP",
  GC_ROOM_CREATE_REQ: "GC_ROOM_CREATE_REQ",
  GC_ROOM_JOIN_REQ: "GC_ROOM_JOIN_REQ",
  GC_ROOM_STATE_SYNC: "GC_ROOM_STATE_SYNC",
  GC_ADD_BOT_REQ: "GC_ADD_BOT_REQ",
  GC_MATCH_ENQUEUE_REQ: "GC_MATCH_ENQUEUE_REQ",
  GC_MATCH_FOUND_NOTIFY: "GC_MATCH_FOUND_NOTIFY",
  GC_ROOM_LEAVE_REQ: "GC_ROOM_LEAVE_REQ",
  GC_PROFILE_UPDATE_REQ: "GC_PROFILE_UPDATE_REQ",
  GC_PROFILE_UPDATE_RESP: "GC_PROFILE_UPDATE_RESP",
  // ---- 账户系统（doc/account-system-design.md §四）----
  GC_REGISTER_REQ: "GC_REGISTER_REQ",
  GC_REGISTER_RESP: "GC_REGISTER_RESP",
  GC_PASSWORD_LOGIN_REQ: "GC_PASSWORD_LOGIN_REQ",
  GC_PASSWORD_LOGIN_RESP: "GC_PASSWORD_LOGIN_RESP",
  GC_PASSWORD_CHANGE_REQ: "GC_PASSWORD_CHANGE_REQ",
  GC_PASSWORD_CHANGE_RESP: "GC_PASSWORD_CHANGE_RESP",
  GC_PROFILE_REQ: "GC_PROFILE_REQ",
  GC_PROFILE_RESP: "GC_PROFILE_RESP",
  GC_BIND_LIST_REQ: "GC_BIND_LIST_REQ",
  GC_BIND_LIST_RESP: "GC_BIND_LIST_RESP",
  GC_UNBIND_REQ: "GC_UNBIND_REQ",
  GC_UNBIND_RESP: "GC_UNBIND_RESP",
  GC_ROOM_READY_REQ: "GC_ROOM_READY_REQ",
  GC_ROOM_START_REQ: "GC_ROOM_START_REQ",
  GC_MATCH_OVER_NOTIFY: "GC_MATCH_OVER_NOTIFY",
  GC_MATCH_CANCEL_REQ: "GC_MATCH_CANCEL_REQ",
  GC_RESUME_QUERY_REQ: "GC_RESUME_QUERY_REQ",
  GC_RESUME_QUERY_RESP: "GC_RESUME_QUERY_RESP",
  GC_STATS_QUERY_REQ: "GC_STATS_QUERY_REQ",
  GC_STATS_QUERY_RESP: "GC_STATS_QUERY_RESP",
  GC_REPLAY_QUERY_REQ: "GC_REPLAY_QUERY_REQ",
  GC_REPLAY_QUERY_RESP: "GC_REPLAY_QUERY_RESP",

  // --- Host 选举与 WebRTC 信令（一阶段预留） ---
  NET_PROBE_REPORT_REQ: "NET_PROBE_REPORT_REQ",
  HOST_ELECT_NOTIFY: "HOST_ELECT_NOTIFY",
  RTC_SIGNAL_SDP: "RTC_SIGNAL_SDP",
  RTC_SIGNAL_ICE: "RTC_SIGNAL_ICE",
  HOST_MIGRATE_START_NOTIFY: "HOST_MIGRATE_START_NOTIFY",
  HOST_MIGRATE_COMPLETE_NOTIFY: "HOST_MIGRATE_COMPLETE_NOTIFY",
  HOST_LOST_REPORT: "HOST_LOST_REPORT",
  NET_REPROBE_REQ: "NET_REPROBE_REQ",
  RECOVERY_SHARE_REPORT: "RECOVERY_SHARE_REPORT",

  // --- Play Center 对局控制与状态 ---
  PC_JOIN_SESSION_REQ: "PC_JOIN_SESSION_REQ",
  PC_GAME_SNAPSHOT: "PC_GAME_SNAPSHOT",
  PC_DEAL_CARDS_NOTIFY: "PC_DEAL_CARDS_NOTIFY",
  PC_TRIBUTE_REQ: "PC_TRIBUTE_REQ",
  PC_TRIBUTE_NOTIFY: "PC_TRIBUTE_NOTIFY",
  PC_RETURN_TRIBUTE_REQ: "PC_RETURN_TRIBUTE_REQ",
  PC_RETURN_TRIBUTE_NOTIFY: "PC_RETURN_TRIBUTE_NOTIFY",
  PC_PLAY_CARDS_REQ: "PC_PLAY_CARDS_REQ",
  PC_PLAY_CARDS_NOTIFY: "PC_PLAY_CARDS_NOTIFY",
  PC_TURN_CHANGE_NOTIFY: "PC_TURN_CHANGE_NOTIFY",
  PC_HOSTAGE_TOGGLE_REQ: "PC_HOSTAGE_TOGGLE_REQ",
  PC_ROUND_OVER_NOTIFY: "PC_ROUND_OVER_NOTIFY",
  PC_MATCH_OVER_NOTIFY: "PC_MATCH_OVER_NOTIFY",
  PC_EVENT_BATCH: "PC_EVENT_BATCH",
  PC_EVENT_GAP_REQ: "PC_EVENT_GAP_REQ",
  PC_RESYNC_REQ: "PC_RESYNC_REQ",
  PC_ERROR_NOTIFY: "PC_ERROR_NOTIFY",
  PC_START_NEXT_ROUND_REQ: "PC_START_NEXT_ROUND_REQ",
  PC_HINT_REQ: "PC_HINT_REQ",
  PC_HINT_RESP: "PC_HINT_RESP",

  // --- 通用链路 ---
  SYS_HEARTBEAT_PING: "SYS_HEARTBEAT_PING",
  SYS_HEARTBEAT_PONG: "SYS_HEARTBEAT_PONG",
  SYS_ERROR_NOTIFY: "SYS_ERROR_NOTIFY",
} as const;

export type MsgType = (typeof MsgType)[keyof typeof MsgType];

// ==================== 基础数据结构 ====================

/** 花色：0 方片 1 梅花 2 红桃 3 黑桃 4 王 */
export type Suit = 0 | 1 | 2 | 3 | 4;

export interface CardDto {
  id: number;
  suit: Suit;
  /** 2..13(2..K), 14(A), 15(小王), 16(大王) */
  rank: number;
  /** 当前级牌逻辑权重 2..17 */
  weight: number;
  isWild: boolean;
}

export interface HandPatternDto {
  type: string;
  mainWeight: number;
  length: number;
  cards: CardDto[];
}

export type HostMode = "SERVER" | "CLIENT_P2P" | "LOCAL_OFFLINE";

export type PlatformType = "WEB" | "ANDROID" | "IOS";

// ==================== 信封 ====================

/**
 * 统一消息信封（对应 Protobuf `Envelope`）。
 * JSON 模式下 payload 直接内嵌对象，不再做二次序列化。
 */
export interface Envelope<T = unknown> {
  /** UUID，用于去重与请求-响应关联 */
  msgId: string;
  msgType: MsgType;
  /** 发送端 UTC 毫秒时间戳 */
  timestampMs: number;
  /** Host→Peer 对局事件序号（仅下行对局消息填写） */
  seqNo?: number;
  /** 对局纪元号 */
  epoch?: number;
  roomId?: string;
  matchId?: string;
  /** 发送者 userId；Host 以连接绑定身份为准 */
  senderId?: string;
  /** 发送者座位号（仅 Peer→Host 请求填写） */
  seatNo?: number;
  /** 请求-响应关联：响应回填请求的 msgId */
  replyTo?: string;
  payload: T;
}

// ==================== Game Center 消息体 ====================

export interface AuthReq {
  /** 游客模式仅需昵称 */
  nickname: string;
  /** 重连时携带，用于恢复会话 */
  token?: string;
}

export interface ProfileUpdateReq {
  nickname: string;
}

export interface ProfileUpdateResp {
  ok: boolean;
  nickname: string;
  error?: string;
}

// ==================== 账户系统（doc/account-system-design.md） ====================

/** 登录方式 */
export type IdentityKind = "PASSWORD" | "PHONE" | "WECHAT" | "APPLE" | "GUEST";

export interface RegisterReq {
  /** 用户名（2~16 位字母数字下划线）或邮箱；以 @ 判定按邮箱处理 */
  account: string;
  password: string;
  nickname?: string;
  /** 游客转正式：携带当前游客 userId，注册成功后自动合并其数据 */
  guestUserId?: string;
  /** 当前会话 token：用于注册后撤销旧游客会话 */
  guestToken?: string;
}

export interface RegisterResp {
  ok: boolean;
  userId: string;
  token: string;
  nickname: string;
  /** 是否新注册（false = 账号已存在导致的失败场景除外） */
  isNew?: boolean;
  error?: string;
}

export interface PasswordLoginReq {
  account: string;
  password: string;
}

export interface PasswordLoginResp {
  ok: boolean;
  userId: string;
  token: string;
  nickname: string;
  error?: string;
}

export interface PasswordChangeReq {
  oldPassword: string;
  newPassword: string;
}

export interface PasswordChangeResp {
  ok: boolean;
  error?: string;
}

/** 已绑定的登录方式（脱敏展示） */
export interface IdentityDto {
  identityId: string;
  kind: IdentityKind;
  /** 脱敏展示：用户名 / 邮箱 / 138****1234 / 微信昵称 */
  display: string;
  createdAt: number;
}

export interface BindListResp {
  ok: boolean;
  identities: IdentityDto[];
  error?: string;
}

export interface UnbindReq {
  identityId: string;
}

export interface UnbindResp {
  ok: boolean;
  error?: string;
}

/** 段位（青铜→雀圣，每段 3 小级） */
export type Tier = "BRONZE" | "SILVER" | "GOLD" | "PLATINUM" | "DIAMOND" | "MASTER" | "GRANDMASTER";

export interface RankDto {
  points: number;
  tier: Tier;
  /** 段内小级（1~3） */
  division: number;
  seasonId: string;
}

export interface ProfileResp {
  ok: boolean;
  profile: {
    userId: string;
    nickname: string;
    isGuest: boolean;
    createdAt: number;
  };
  rank: RankDto | null;
  stats: PlayerStatsDto | null;
  error?: string;
}

export interface AuthResp {
  ok: boolean;
  userId: string;
  token: string;
  nickname: string;
  error?: string;
}

export interface RuleConfigDto {
  /** 过 A 失败 N 次降回 2；null 表示关闭罚则 */
  passAFailLimit: number | null;
  turnTimeoutMs: number;
  tributeTimeoutMs: number;
}

export interface RoomCreateReq {
  roomKind: "FRIEND" | "RANKED";
  ruleConfig?: Partial<RuleConfigDto>;
}

export interface RoomJoinReq {
  roomCode: string;
}

export interface RoomLeaveReq {
  reason?: string;
}

export interface RoomReadyReq {
  ready: boolean;
}

export interface RoomStartReq {
  firstLeaderSeat?: number;
}

export interface AddBotReq {
  seatNo: number;
  difficulty: "EASY" | "MEDIUM" | "MASTER";
}

export interface MatchEnqueueReq {
  mode: "CASUAL" | "RANKED";
  /** 双排：与好友同队 */
  teamWith?: string;
}

export interface MatchFoundNotify {
  roomId: string;
  hostMode: HostMode;
  /** SERVER 模式下云端 Play Center 接入地址 */
  playEndpoint: string;
  sessionToken: string;
  epoch: number;
}

export interface RoomSeatDto {
  seatNo: number;
  userId: string | null;
  nickname: string | null;
  isBot: boolean;
  botDifficulty?: "EASY" | "MEDIUM" | "MASTER";
  isReady: boolean;
  isOnline: boolean;
  platform: PlatformType;
}

export interface RoomStateDto {
  roomId: string;
  roomCode: string;
  ownerUserId: string;
  roomKind: "FRIEND" | "RANKED";
  ruleConfig: RuleConfigDto;
  seats: RoomSeatDto[];
  status: "WAITING" | "PLAYING" | "DISBANDED";
  matchId: string | null;
}

export interface ResumeQueryResp {
  ok: boolean;
  roomId?: string;
  matchId?: string;
  playEndpoint?: string;
  sessionToken?: string;
  epoch?: number;
  error?: string;
}

export interface PlayerStatsDto {
  userId: string;
  nickname: string;
  totalMatches: number;
  wins: number;
  losses: number;
  doubleDownRounds: number;
  passACount: number;
  rankedMatches: number;
  rankedWins: number;
}

export interface StatsQueryResp {
  ok: boolean;
  stats: PlayerStatsDto | null;
  error?: string;
}

export interface ReplayRecordDto {
  replayCode: string;
  matchId: string;
  roomKind: string;
  finishedAt: number;
  winnerTeam: 0 | 1;
  teamLevels: [number, number];
  players: Array<{ userId: string; nickname: string; seatNo: number; team: 0 | 1; isBot: boolean }>;
  seed: number;
  /** 完整操作流水（可用于重放） */
  actions: ReplayActionDto[];
  rounds: ReplayRoundDto[];
}

export interface ReplayActionDto {
  roundNo: number;
  seq: number;
  type: "TRIBUTE" | "RETURN_TRIBUTE" | "PLAY" | "PASS";
  seatNo: number;
  cardIds: number[];
  /** 出牌的牌面（用于明细日志渲染）；PASS 时为空 */
  cards?: CardDto[];
  /** 识别出的牌型名（如“顺子”“四炸”）；仅 PLAY 有效 */
  patternType?: string;
}

export interface ReplayRoundDto {
  roundNo: number;
  levelRank: number;
  finishedOrder: number[];
  winTeam: 0 | 1;
  resultType: string;
  levelGain: number;
  passedA: boolean;
}

// ==================== Host 选举（预留） ====================

export interface HostElectNotify {
  hostMode: HostMode;
  hostUserId: string | null;
  playEndpoint: string;
  sessionToken: string;
  levelRank: number;
  epoch: number;
}

// ==================== Play Center 消息体 ====================

export interface JoinSessionReq {
  userId: string;
  sessionToken: string;
  lastEpoch?: number;
  lastSeqNo?: number;
}

export interface JoinSessionResp {
  ok: boolean;
  seatNo: number;
  epoch: number;
  error?: string;
}

export interface PlayCardsReq {
  isPass: boolean;
  cardIds: number[];
  turnSeq: number;
}

export interface TributeReq {
  cardId: number;
  turnSeq: number;
}

export interface HostageToggleReq {
  enable: boolean;
}

export interface StartNextRoundReq {
  /** 请求者座位号，用于校验权限 */
  seatNo?: number;
}

export interface HintResp {
  ok: boolean;
  /** 可出牌组合列表（按“最小代价压制”排序） */
  candidates: number[][];
  error?: string;
}

/** 对局事件（增量同步）。对应 Protobuf `GameEvent` 的 oneof event */
export interface GameEventDto {
  seqNo: number;
  timestampMs: number;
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

export interface EventBatchDto {
  fromSeq: number;
  toSeq: number;
  events: GameEventDto[];
}

export interface EventGapReq {
  fromSeq: number;
  toSeq: number;
}

export interface ResyncReq {
  lastSeq: number;
}

export interface ErrorNotify {
  code: string;
  reason: string;
  /** 冲突时回填，便于 Peer 端刷新 */
  currentTurnSeq?: number;
}

/** 玩家公开信息（脱敏） */
export interface PlayerPublicInfo {
  seatNo: number;
  userId: string;
  nickname: string;
  /** 头像标识（0~7，由服务端按 userId 稳定派生；客户端据此渲染预置头像） */
  avatarSeed?: number;
  /** 个人段位（仅排位局有数据；休闲局 null） */
  rankTier?: "BRONZE" | "SILVER" | "GOLD" | "PLATINUM" | "DIAMOND" | "MASTER" | "GRANDMASTER" | null;
  team: 0 | 1;
  isBot: boolean;
  botDifficulty?: "EASY" | "MEDIUM" | "MASTER";
  isHostage: boolean;
  isOnline: boolean;
  remainingCount: number;
  finishedRank: number | null;
}

export interface TableStateDto {
  currentTurnSeat: number;
  turnSeq: number;
  turnDeadlineMs: number | null;
  turnRemainingMs: number | null;
  lastTrickWinnerSeat: number | null;
  lastTrickPattern: HandPatternDto | null;
  /** 最近一手出牌的牌面（含出牌者），用于桌面展示 */
  lastPlayed: { seatNo: number; cards: CardDto[]; pattern: HandPatternDto } | null;
  /** 本轮各家的“不出”状态（座位 -> 是否已不出），用于 UI 显示“不出”气泡 */
  passedSeats: number[];
}

export interface TributeViewDto {
  mode: "NONE" | "SINGLE" | "DOUBLE" | "ANTI_TRIBUTE";
  /** 需要进贡的座位（若 viewer 在其中，则 eligibleTributeIds 可用） */
  pendingGivers: number[];
  /** 需要还贡的座位 */
  pendingReceivers: number[];
  /** 当 viewer 为贡方时的合法贡牌 */
  eligibleTributeIds: number[];
  /** 当 viewer 为受贡方时的合法还贡牌 */
  eligibleReturnIds: number[];
  isReturnFallback: boolean;
  /** 贡牌去向：fromSeat -> toSeat（配对确定后填充） */
  targets: Record<number, number>;
}

export interface MatchInfoDto {
  matchId: string;
  roomId: string;
  roomKind: "FRIEND" | "RANKED";
  epoch: number;
  roundNo: number;
  teamLevels: [number, number];
  attackTeam: 0 | 1 | null;
  failACount: [number, number];
  levelRank: number;
  matchState: string;
  matchWinnerTeam: 0 | 1 | null;
}

export interface RoundSettlementDto {
  roundNo: number;
  settlementTime?: number;
  levelRank: number;
  finishedOrder: number[];
  winTeam: 0 | 1;
  resultType: "DOUBLE_DOWN" | "SINGLE_DOWN" | "LAST_PLACE_WIN";
  levelGain: number;
  passedA: boolean;
  matchWinnerTeam: 0 | 1 | null;
  nextTeamLevels: [number, number];
  nextAttackTeam: 0 | 1;
  failACountAfter?: [number, number];
}

export interface RoundStateInfoDto {
  roundState: string;
  finishedOrder: number[];
  settlement: RoundSettlementDto | null;
  tribute: TributeViewDto;
}

/** 按玩家视角脱敏的对局视图快照 */
export interface ViewSnapshot {
  epoch: number;
  lastSeqNo: number;
  viewerSeat: number;
  matchInfo: MatchInfoDto;
  roundState: RoundStateInfoDto;
  /** 仅本家手牌明文 */
  myHand: CardDto[];
  players: PlayerPublicInfo[];
  table: TableStateDto;
  ruleConfig: RuleConfigDto;
}

// ==================== 工具函数 ====================

let counter = 0;

/** 生成全局唯一 msgId（UUID v4 格式） */
export function newMsgId(): string {
  counter = (counter + 1) % 0xffffffff;
  const hex = "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
  return `${hex}-${counter.toString(16).padStart(8, "0")}`;
}
