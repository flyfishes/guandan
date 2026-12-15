/**
 * Game Center 核心业务：鉴权、房间、匹配、Server Host 分配、结算落库。
 *
 * 一阶段所有对局均为 SERVER 模式（Web 端不能担任 Client Host，Android/iOS 暂缓）。
 * 运营开关 allowClientHostForRanked 保留接口，默认关闭。
 */
import type {
  AuthReq,
  AuthResp,
  HostMode,
  MatchFoundNotify,
  PlayerStatsDto,
  ReplayRecordDto,
  RoomStateDto,
  RuleConfigDto,
  RoomSeatDto,
  PlatformType,
} from "@guandan/protocol";
import { RULE_LIMITS } from "@guandan/play-center-core";
import type { MatchEndedSummary } from "@guandan/play-center-server";
import { SessionManager } from "./session-manager.js";
import { InMemoryStore, type IStore } from "./store/store.js";
import { AuthService } from "./auth/auth-service.js";
import { RankService, currentSeasonId } from "./rank/rank-service.js";

export const MATCH_BOT_FILL_TIMEOUT_MS = 15_000;

export type RoomKind = "FRIEND" | "RANKED";
export type MatchMode = "CASUAL" | "RANKED";

export interface Session {
  userId: string;
  nickname: string;
  platform: PlatformType;
  /** 下行发送函数（由网络层注入） */
  send: (msgType: string, payload: unknown, extra?: Record<string, unknown>) => void;
  roomId: string | null;
}

export interface Room {
  roomId: string;
  roomCode: string;
  ownerUserId: string;
  roomKind: RoomKind;
  ruleConfig: RuleConfigDto;
  seats: RoomSeatDto[];
  status: "WAITING" | "PLAYING" | "DISBANDED";
  matchId: string | null;
  createdAt: number;
}

/** 对局实例由 Play Center 层创建；Game Center 只持有回调句柄 */
export interface MatchHandle {
  matchId: string;
  roomId: string;
  seatUserIds: string[];
}

export interface GameCenterOptions {
  store?: IStore;
  /** 运营开关：允许排位/比赛局使用 Client Host（默认关闭，一阶段无 Client Host 实现） */
  allowClientHostForRanked?: boolean;
  /** 对局启动器：由组合根注入，创建 RoomRunner 并返回句柄 */
  launchMatch: (params: {
    roomId: string;
    roomKind: RoomKind;
    matchId: string;
    seats: Array<{ userId: string; nickname: string; seatNo: number; isBot: boolean; botDifficulty?: "EASY" | "MEDIUM" | "MASTER"; rankTier?: "BRONZE" | "SILVER" | "GOLD" | "PLATINUM" | "DIAMOND" | "MASTER" | "GRANDMASTER" | null }>;
    ruleConfig: RuleConfigDto;
    firstLeaderSeat: number;
    onMatchEnded: (summary: MatchEndedSummary) => void;
  }) => MatchHandle;
  playEndpoint: string;
  /** 票据管理器（与 Play Center 网关共享同一实例） */
  sessionManager?: SessionManager;
  now?: () => number;
  setTimeoutFn?: (cb: () => void, ms: number) => unknown;
  clearTimeoutFn?: (h: unknown) => void;
  /** 休闲匹配超时 Bot 补位时长 */
  botFillTimeoutMs?: number;
}

interface MatchQueueEntry {
  userId: string;
  mode: MatchMode;
  enqueuedAt: number;
  timer: unknown;
}

function randomCode(): string {
  return String(Math.floor(100000 + Math.random() * 900000));
}

function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function normalizeRuleConfig(input?: Partial<RuleConfigDto> | null): RuleConfigDto {
  const t = input?.turnTimeoutMs;
  const tr = input?.tributeTimeoutMs;
  const pf = input?.passAFailLimit;
  return {
    passAFailLimit: pf === undefined ? 3 : pf === null ? null : Math.min(RULE_LIMITS.passAFailLimit.max, Math.max(RULE_LIMITS.passAFailLimit.min, Math.floor(pf))),
    turnTimeoutMs: t === undefined ? RULE_LIMITS.turnTimeoutMs.default : Math.min(RULE_LIMITS.turnTimeoutMs.max, Math.max(RULE_LIMITS.turnTimeoutMs.min, Math.floor(t))),
    tributeTimeoutMs: tr === undefined ? RULE_LIMITS.tributeTimeoutMs.default : Math.min(RULE_LIMITS.tributeTimeoutMs.max, Math.max(RULE_LIMITS.tributeTimeoutMs.min, Math.floor(tr))),
  };
}

export class GameCenterService {
  private readonly sessions = new Map<string, Session>();
  private readonly rooms = new Map<string, Room>();
  private readonly roomsByCode = new Map<string, string>();
  private readonly userRoom = new Map<string, string>();
  private readonly queue: MatchQueueEntry[] = [];
  public readonly tickets: SessionManager;
  public readonly store: IStore;
  /** 账户内核（注册/登录/绑定/合并，doc/account-system-design.md） */
  public readonly auth: AuthService;
  /** 段位计算 */
  public readonly ranks: RankService;
  private readonly opts: GameCenterOptions;
  private readonly now: () => number;
  private readonly setTimeoutFn: (cb: () => void, ms: number) => unknown;
  private readonly clearTimeoutFn: (h: unknown) => void;
  private matchSeq = 0;
  private botSeq = 0;

  public constructor(opts: GameCenterOptions) {
    this.opts = opts;
    this.store = opts.store ?? new InMemoryStore();
    this.tickets = opts.sessionManager ?? new SessionManager();
    this.auth = new AuthService(this.store);
    this.ranks = new RankService(this.store);
    this.now = opts.now ?? (() => Date.now());
    this.setTimeoutFn = opts.setTimeoutFn ?? ((cb, ms) => setTimeout(cb, ms));
    this.clearTimeoutFn = opts.clearTimeoutFn ?? ((h) => clearTimeout(h as NodeJS.Timeout));
  }

  // ==================== 鉴权 ====================

  /**
   * 注册/密码登录成功后：把 userId 绑定到该 WS 连接的下行函数（等价 authenticate 的会话建立部分），
   * 并恢复房间在线状态。
   */
  public attachSession(userId: string, send: Session["send"], platform: PlatformType = "WEB"): void {
    const nickname = this.store.getUser(userId)?.nickname ?? this.store.getProfile(userId)?.nickname ?? userId;
    const session: Session = { userId, nickname, platform, send, roomId: null };
    this.sessions.set(userId, session);
    const existingRoomId = this.userRoom.get(userId);
    if (existingRoomId) {
      session.roomId = existingRoomId;
      const room = this.rooms.get(existingRoomId);
      if (room) this.markOnline(room, userId, true);
    }
  }

  /** 兼容旧客户端的游客/token 登录（新账号密码通道走 auth.* 与网关 GC_REGISTER/GC_PASSWORD_LOGIN） */
  public authenticate(req: AuthReq, send: Session["send"], platform: PlatformType = "WEB"): AuthResp {
    // token 优先：Session token（新体系）或旧 tk_ token（兼容既有客户端）
    const valid = req.token ? this.auth.validateToken(req.token) : null;
    const user = valid ? this.store.getUser(valid.userId) ?? this.store.createUser(valid.nickname) : this.store.createUser(req.nickname);
    const session: Session = { userId: user.userId, nickname: user.nickname, platform, send, roomId: null };
    this.sessions.set(user.userId, session);
    // 若已在房间中（重连），恢复关联
    const existingRoomId = this.userRoom.get(user.userId);
    if (existingRoomId) {
      session.roomId = existingRoomId;
      const room = this.rooms.get(existingRoomId);
      if (room) this.markOnline(room, user.userId, true);
    }
    return { ok: true, userId: user.userId, token: user.token, nickname: user.nickname };
  }

  /** 更新昵称：同步账号、会话、战绩以及所在房间的座位显示 */
  public updateNickname(userId: string, nickname: string): { ok: boolean; nickname?: string; error?: string } {
    const name = nickname.trim().slice(0, 12);
    if (!name) return { ok: false, error: "昵称不能为空" };
    const rec = this.store.updateNickname(userId, name);
    if (!rec) return { ok: false, error: "用户不存在" };
    const session = this.sessions.get(userId);
    if (session) session.nickname = name;
    const roomId = this.userRoom.get(userId);
    const room = roomId ? this.rooms.get(roomId) : undefined;
    if (room) {
      const seat = room.seats.find((s) => s.userId === userId);
      if (seat) {
        seat.nickname = name;
        this.broadcastRoomState(room);
      }
      // 进行中的对局：同步到对局引擎，让牌桌上立即显示新昵称
      if (room.status === "PLAYING" && room.matchId) {
        const seatNo = this.seatOf(room, userId);
        if (seatNo >= 0) this.onNicknameChanged?.(room.matchId, seatNo, name);
      }
    }
    return { ok: true, nickname: name };
  }

  public getSession(userId: string): Session | undefined {
    return this.sessions.get(userId);
  }

  public disconnect(userId: string): void {
    const s = this.sessions.get(userId);
    if (!s) return;
    this.sessions.delete(userId);
    const roomId = this.userRoom.get(userId);
    if (!roomId) return;
    const room = this.rooms.get(roomId);
    if (!room) return;
    this.markOnline(room, userId, false);
    if (room.status === "PLAYING") this.onSeatOffline?.(room.matchId!, this.seatOf(room, userId));
  }

  /** 由组合根注入：座位掉线时通知 Play Center */
  public onSeatOffline: ((matchId: string, seatNo: number) => void) | null = null;
  /** 由组合根注入：玩家改名时同步到进行中的对局 */
  public onNicknameChanged: ((matchId: string, seatNo: number, nickname: string) => void) | null = null;

  // ==================== 房间 ====================

  public createRoom(userId: string, roomKind: RoomKind, ruleConfig?: Partial<RuleConfigDto>): RoomStateDto {
    this.leaveCurrentRoom(userId, "create");
    const roomId = makeId("RM");
    let code = randomCode();
    while (this.roomsByCode.has(code)) code = randomCode();
    const room: Room = {
      roomId,
      roomCode: code,
      ownerUserId: userId,
      roomKind,
      ruleConfig: normalizeRuleConfig(roomKind === "RANKED" ? { passAFailLimit: 3, turnTimeoutMs: 30_000, tributeTimeoutMs: 15_000 } : ruleConfig),
      seats: [0, 1, 2, 3].map((n) => ({ seatNo: n, userId: null, nickname: null, isBot: false, isReady: false, isOnline: false, platform: "WEB" })),
      status: "WAITING",
      matchId: null,
      createdAt: this.now(),
    };
    this.rooms.set(roomId, room);
    this.roomsByCode.set(code, roomId);
    this.joinSeat(room, 0, userId);
    this.broadcastRoomState(room);
    return this.toDto(room);
  }

  public joinRoom(userId: string, roomCode: string): { ok: boolean; error?: string; room?: RoomStateDto } {
    const roomId = this.roomsByCode.get(roomCode.trim());
    const room = roomId ? this.rooms.get(roomId) : undefined;
    if (!room) return { ok: false, error: "房间不存在" };
    if (room.status !== "WAITING") return { ok: false, error: "对局已开始" };
    if (this.userRoom.has(userId) && this.userRoom.get(userId) !== roomId) this.leaveCurrentRoom(userId, "join-other");
    if (this.userRoom.get(userId) === roomId) return { ok: true, room: this.toDto(room) };
    const empty = room.seats.find((s) => s.userId === null && !s.isBot);
    if (!empty) return { ok: false, error: "房间已满" };
    this.joinSeat(room, empty.seatNo, userId);
    this.broadcastRoomState(room);
    this.scheduleAutoStart(room);
    return { ok: true, room: this.toDto(room) };
  }

  public leaveRoom(userId: string): void {
    this.leaveCurrentRoom(userId, "leave");
  }

  public setReady(userId: string, ready: boolean): { ok: boolean; error?: string; room?: RoomStateDto } {
    const room = this.roomOf(userId);
    if (!room) return { ok: false, error: "不在房间中" };
    if (room.status !== "WAITING") return { ok: false, error: "对局已开始" };
    const seat = room.seats.find((s) => s.userId === userId);
    if (!seat) return { ok: false, error: "不在房间中" };
    seat.isReady = ready;
    this.broadcastRoomState(room);
    this.scheduleAutoStart(room);
    return { ok: true, room: this.toDto(room) };
  }

  /**
   * 自动开局（DECISIONS.md I37）：任何类型的房间，只要 4 个座位全部有人（真人或电脑）
   * 且所有真人都已准备（房主视为始终准备），即自动开局，无需房主手动点击“开始”。
   *
   * 通过微任务推迟到当前调用栈之后执行，保证本次操作（准备/加电脑/加入）的响应
   * 先于对局通知到达客户端。
   */
  private scheduleAutoStart(room: Room): void {
    queueMicrotask(() => {
      if (room.status !== "WAITING") return; // 已被手动开局或其他路径触发
      if (!this.isAutoStartReady(room)) return;
      this.launch(room);
    });
  }

  /** 是否满足自动开局条件：4 席全满 + 所有真人已准备（房主免准备） */
  public isAutoStartReady(room: Room): boolean {
    if (room.status !== "WAITING") return false;
    const occupied = room.seats.filter((s) => s.userId !== null);
    if (occupied.length !== 4) return false;
    const humans = occupied.filter((s) => !s.isBot);
    return humans.every((s) => s.isReady || s.userId === room.ownerUserId);
  }

  public addBot(userId: string, seatNo: number, difficulty: "EASY" | "MEDIUM" | "MASTER"): { ok: boolean; error?: string; room?: RoomStateDto } {
    const room = this.roomOf(userId);
    if (!room) return { ok: false, error: "不在房间中" };
    if (room.ownerUserId !== userId) return { ok: false, error: "只有房主可以添加电脑" };
    if (room.roomKind !== "FRIEND") return { ok: false, error: "排位房不支持添加电脑" };
    if (room.status !== "WAITING") return { ok: false, error: "对局已开始" };
    const seat = room.seats[seatNo];
    if (!seat) return { ok: false, error: "无效座位" };
    if (seat.userId !== null || seat.isBot) return { ok: false, error: "该座位已有玩家" };
    this.botSeq += 1;
    seat.isBot = true;
    seat.userId = `bot_${this.botSeq}`;
    seat.nickname = `电脑${this.botSeq}`;
    seat.botDifficulty = difficulty;
    seat.isReady = true;
    this.broadcastRoomState(room);
    this.scheduleAutoStart(room);
    return { ok: true, room: this.toDto(room) };
  }

  public removeBot(userId: string, seatNo: number): { ok: boolean; error?: string; room?: RoomStateDto } {
    const room = this.roomOf(userId);
    if (!room) return { ok: false, error: "不在房间中" };
    if (room.ownerUserId !== userId) return { ok: false, error: "只有房主可以移除电脑" };
    const seat = room.seats[seatNo];
    if (!seat || !seat.isBot) return { ok: false, error: "该座位不是电脑" };
    seat.isBot = false;
    seat.userId = null;
    seat.nickname = null;
    seat.botDifficulty = undefined;
    seat.isReady = false;
    this.broadcastRoomState(room);
    return { ok: true, room: this.toDto(room) };
  }

  public startRoom(userId: string, firstLeaderSeat?: number): { ok: boolean; error?: string; match?: MatchFoundNotify } {
    const room = this.roomOf(userId);
    if (!room) return { ok: false, error: "不在房间中" };
    if (room.ownerUserId !== userId && room.roomKind !== "RANKED") return { ok: false, error: "只有房主可以开始对局" };
    if (room.status !== "WAITING") return { ok: false, error: "对局已开始" };
    const occupied = room.seats.filter((s) => s.userId !== null);
    if (occupied.length !== 4) return { ok: false, error: "需要 4 名玩家（可在空位添加电脑）" };
    const humans = occupied.filter((s) => !s.isBot);
    if (humans.some((s) => !s.isReady && s.userId !== room.ownerUserId)) return { ok: false, error: "有玩家尚未准备" };
    return this.launch(room, firstLeaderSeat);
  }

  /** 分配 Host 并启动对局。一阶段恒为 SERVER 模式。 */
  private launch(room: Room, firstLeaderSeat?: number): { ok: boolean; error?: string; match?: MatchFoundNotify } {
    if (room.status !== "WAITING") return { ok: false, error: "对局已开始" };
    const hostMode = this.electHostMode(room);
    if (hostMode !== "SERVER") {
      // 一阶段无 Client Host 实现；兜底为 SERVER（arch-net.md：无法直连时回退云端）
    }
    this.matchSeq += 1;
    const matchId = makeId("MT");
    room.matchId = matchId;
    room.status = "PLAYING";
    const leader = firstLeaderSeat ?? Math.floor(Math.random() * 4);
    const seats = room.seats.map((s) => ({
      userId: s.userId!,
      nickname: s.nickname ?? s.userId!,
      seatNo: s.seatNo,
      isBot: s.isBot,
      botDifficulty: s.botDifficulty,
      // 个人段位：仅排位局携带（休闲局 null；电脑无段位）
      rankTier: room.roomKind === "RANKED" && !s.isBot && s.userId ? (this.store.getRank(s.userId)?.tier ?? null) : null,
    }));
    // 签发票据并通知
    const notify: MatchFoundNotify = {
      roomId: room.roomId,
      hostMode: "SERVER",
      playEndpoint: this.opts.playEndpoint,
      sessionToken: "",
      epoch: 1,
    };
    for (const s of seats) {
      if (s.isBot) continue;
      const { token, epoch } = this.tickets.issue(room.roomId, matchId, s.seatNo, s.userId);
      const session = this.sessions.get(s.userId);
      session?.send("GC_MATCH_FOUND_NOTIFY", { ...notify, sessionToken: token, epoch }, { roomId: room.roomId, matchId });
    }
    this.opts.launchMatch({
      roomId: room.roomId,
      roomKind: room.roomKind,
      matchId,
      seats,
      ruleConfig: room.ruleConfig,
      firstLeaderSeat: leader,
      onMatchEnded: (summary) => this.onMatchEnded(summary),
    });
    this.broadcastRoomState(room);
    return { ok: true, match: notify };
  }

  /**
   * Host 模式选举（一阶段简化）：
   *  - 排位房：默认 SERVER（除非运营开关打开且满足条件——一阶段无移动端，恒不满足）
   *  - 好友房：若所有真人都是移动端且满足 P2P 条件则 CLIENT_P2P；一阶段无移动端探测数据，恒 SERVER
   */
  public electHostMode(room: Room): HostMode {
    const humans = room.seats.filter((s) => s.userId !== null && !s.isBot);
    const allMobile = humans.length > 0 && humans.every((s) => s.platform !== "WEB");
    if (room.roomKind === "RANKED" && !this.opts.allowClientHostForRanked) return "SERVER";
    if (!allMobile) return "SERVER";
    // 一阶段未实现 WebRTC 探测：移动端也回退 SERVER
    return "SERVER";
  }

  // ==================== 匹配 ====================

  public enqueueMatch(userId: string, mode: MatchMode): { ok: boolean; error?: string } {
    if (this.queue.some((q) => q.userId === userId)) return { ok: false, error: "已在匹配队列中" };
    if (this.userRoom.has(userId)) return { ok: false, error: "请先离开当前房间" };
    const entry: MatchQueueEntry = { userId, mode, enqueuedAt: this.now(), timer: null };
    entry.timer = this.setTimeoutFn(() => this.onQueueTimeout(userId), this.opts.botFillTimeoutMs ?? MATCH_BOT_FILL_TIMEOUT_MS);
    this.queue.push(entry);
    this.tryFormMatch(mode);
    return { ok: true };
  }

  public dequeueMatch(userId: string): void {
    const idx = this.queue.findIndex((q) => q.userId === userId);
    if (idx >= 0) {
      this.clearTimeoutFn(this.queue[idx]!.timer);
      this.queue.splice(idx, 1);
    }
  }

  private tryFormMatch(mode: MatchMode): void {
    const entries = this.queue.filter((q) => q.mode === mode);
    if (entries.length < 4) return;
    const picked = entries.slice(0, 4);
    for (const p of picked) this.clearTimeoutFn(p.timer);
    this.queue.splice(0, this.queue.length, ...this.queue.filter((q) => !picked.includes(q)));
    const roomKind: RoomKind = mode === "RANKED" ? "RANKED" : "FRIEND";
    const room = this.createRoom(picked[0]!.userId, roomKind);
    for (let i = 1; i < 4; i++) this.joinSeat(this.rooms.get(room.roomId)!, i, picked[i]!.userId);
    for (const s of this.rooms.get(room.roomId)!.seats) s.isReady = true;
    this.launch(this.rooms.get(room.roomId)!);
  }

  /** 休闲匹配超时：Bot 补齐开局；排位赛不补位，继续等待 */
  private onQueueTimeout(userId: string): void {
    const entry = this.queue.find((q) => q.userId === userId);
    if (!entry) return;
    if (entry.mode === "RANKED") {
      // 排位赛不使用 Bot 补位：继续等待（不重新计时）
      return;
    }
    const casuals = this.queue.filter((q) => q.mode === "CASUAL");
    const humans = casuals.slice(0, 4);
    for (const h of humans) this.clearTimeoutFn(h.timer);
    this.queue.splice(0, this.queue.length, ...this.queue.filter((q) => !humans.includes(q)));
    const room = this.createRoom(humans[0]!.userId, "FRIEND");
    const r = this.rooms.get(room.roomId)!;
    for (let i = 1; i < humans.length; i++) this.joinSeat(r, i, humans[i]!.userId);
    const difficulties: Array<"EASY" | "MEDIUM" | "MASTER"> = ["EASY", "MEDIUM", "MASTER"];
    for (const s of r.seats) {
      if (s.userId === null) {
        this.botSeq += 1;
        s.isBot = true;
        s.userId = `bot_${this.botSeq}`;
        s.nickname = `电脑${this.botSeq}`;
        s.botDifficulty = difficulties[s.seatNo % 3]!;
      }
      s.isReady = true;
    }
    this.launch(r);
  }

  public get queueSnapshot(): Array<{ userId: string; mode: MatchMode }> {
    return this.queue.map((q) => ({ userId: q.userId, mode: q.mode }));
  }

  // ==================== 查询 ====================

  public queryResume(userId: string): { ok: boolean; roomId?: string; matchId?: string; playEndpoint?: string; sessionToken?: string; epoch?: number; error?: string } {
    const roomId = this.userRoom.get(userId);
    const room = roomId ? this.rooms.get(roomId) : undefined;
    if (!room) return { ok: false, error: "当前不在任何对局中" };
    const seat = this.seatOf(room, userId);
    if (seat < 0 || room.status !== "PLAYING" || !room.matchId) return { ok: false, error: "当前没有进行中的对局", roomId: room.roomId };
    const { token, epoch } = this.tickets.issue(room.roomId, room.matchId, seat, userId);
    return { ok: true, roomId: room.roomId, matchId: room.matchId, playEndpoint: this.opts.playEndpoint, sessionToken: token, epoch };
  }

  public queryStats(userId: string): PlayerStatsDto | null {
    return this.store.getStats(userId);
  }

  public async queryReplay(code: string): Promise<ReplayRecordDto | null> {
    return this.store.getReplayByCode(code.trim().toUpperCase());
  }

  public listReplays(userId: string): ReplayRecordDto[] {
    return this.store.listRecentReplays(userId);
  }

  public getRoom(roomId: string): RoomStateDto | null {
    const r = this.rooms.get(roomId);
    return r ? this.toDto(r) : null;
  }

  public roomCodeOf(userId: string): string | null {
    const id = this.userRoom.get(userId);
    return id ? (this.rooms.get(id)?.roomCode ?? null) : null;
  }

  // ==================== 结算 ====================

  /** 对局结束：落库战绩与录像 */
  public async onMatchEnded(summary: MatchEndedSummary): Promise<void> {
    const room = this.rooms.get(summary.roomId);
    const ranked = summary.roomKind === "RANKED";
    const replay = summary.replay;
    await this.store.recordMatch({
      matchId: summary.matchId,
      roomKind: summary.roomKind,
      ranked,
      finishedAt: replay.finishedAt,
      winnerTeam: summary.winnerTeam,
      teamLevels: summary.teamLevels,
      roundNo: summary.roundNo,
      players: summary.players,
      replayCode: replay.replayCode,
    });
    await this.store.saveReplay(replay);
    // 段位计算（仅排位局，doc/account-system-design.md §七）
    try {
      await this.ranks.applyForMatch(
        {
          ranked,
          winnerTeam: summary.winnerTeam,
          hadDoubleDown: replay.rounds.some((r) => r.resultType === "DOUBLE_DOWN" && r.winTeam === summary.winnerTeam),
          passedA: replay.rounds.some((r) => r.passedA && r.winTeam === summary.winnerTeam),
          players: summary.players.map((p) => ({ userId: p.userId, team: p.team, isBot: p.isBot })),
        },
        currentSeasonId(),
      );
    } catch (err) {
      console.error("[guandan] rank apply failed:", err);
    }
    // 双下局数统计
    const doubleDowns = new Map<string, number>();
    for (const r of replay.rounds) {
      if (r.resultType !== "DOUBLE_DOWN") continue;
      for (const p of summary.players) if (p.team === r.winTeam && !p.isBot) doubleDowns.set(p.userId, (doubleDowns.get(p.userId) ?? 0) + 1);
    }
    for (const [uid, n] of doubleDowns) this.store.addDoubleDownRounds(uid, n);
    // 房间回到等待状态，玩家可再次开局
    if (room) {
      room.status = "WAITING";
      room.matchId = null;
      for (const s of room.seats) s.isReady = false;
      this.broadcastRoomState(room);
      for (const s of room.seats) {
        if (s.userId && !s.isBot) this.sessions.get(s.userId)?.send("GC_MATCH_OVER_NOTIFY", { matchId: summary.matchId, winnerTeam: summary.winnerTeam, replayCode: replay.replayCode }, { roomId: room.roomId });
      }
    }
  }

  // ==================== 内部 ====================

  private joinSeat(room: Room, seatNo: number, userId: string): void {
    const seat = room.seats[seatNo]!;
    const session = this.sessions.get(userId);
    seat.userId = userId;
    seat.nickname = session?.nickname ?? userId;
    seat.platform = session?.platform ?? "WEB";
    seat.isOnline = true;
    seat.isBot = false;
    seat.isReady = false;
    this.userRoom.set(userId, room.roomId);
    session && (session.roomId = room.roomId);
  }

  private markOnline(room: Room, userId: string, online: boolean): void {
    const seat = room.seats.find((s) => s.userId === userId);
    if (seat) seat.isOnline = online;
  }

  private seatOf(room: Room, userId: string): number {
    const idx = room.seats.findIndex((s) => s.userId === userId);
    return idx;
  }

  private roomOf(userId: string): Room | undefined {
    const id = this.userRoom.get(userId);
    return id ? this.rooms.get(id) : undefined;
  }

  private leaveCurrentRoom(userId: string, reason: string): void {
    const roomId = this.userRoom.get(userId);
    if (!roomId) return;
    const room = this.rooms.get(roomId);
    this.userRoom.delete(userId);
    const session = this.sessions.get(userId);
    if (session) session.roomId = null;
    if (!room) return;
    if (room.status === "PLAYING") {
      // 对局中离开：座位交给 Bot 托管（由 Play Center 处理），此处仅标记离线
      this.markOnline(room, userId, false);
      return;
    }
    const seat = room.seats.find((s) => s.userId === userId);
    if (seat) {
      seat.userId = null;
      seat.nickname = null;
      seat.isReady = false;
      seat.isOnline = false;
    }
    if (room.ownerUserId === userId) {
      const next = room.seats.find((s) => s.userId !== null && !s.isBot);
      if (next && next.userId) room.ownerUserId = next.userId;
      else {
        room.status = "DISBANDED";
        this.rooms.delete(roomId);
        this.roomsByCode.delete(room.roomCode);
        return;
      }
    }
    if (room.seats.every((s) => s.userId === null)) {
      room.status = "DISBANDED";
      this.rooms.delete(roomId);
      this.roomsByCode.delete(room.roomCode);
      return;
    }
    void reason;
    this.broadcastRoomState(room);
  }

  private broadcastRoomState(room: Room): void {
    const dto = this.toDto(room);
    for (const s of room.seats) {
      if (s.userId && !s.isBot) this.sessions.get(s.userId)?.send("GC_ROOM_STATE_SYNC", dto, { roomId: room.roomId });
    }
  }

  private toDto(room: Room): RoomStateDto {
    return {
      roomId: room.roomId,
      roomCode: room.roomCode,
      ownerUserId: room.ownerUserId,
      roomKind: room.roomKind,
      ruleConfig: { ...room.ruleConfig },
      seats: room.seats.map((s) => ({ ...s })),
      status: room.status,
      matchId: room.matchId,
    };
  }

  /** 测试辅助：清空所有状态 */
  public resetForTest(): void {
    this.sessions.clear();
    this.rooms.clear();
    this.roomsByCode.clear();
    this.userRoom.clear();
    this.queue.splice(0);
  }
}
