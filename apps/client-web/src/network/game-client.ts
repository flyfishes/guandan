/**
 * 客户端网络层：Game Center（/ws）与 Play Center（/ws/play）双通道。
 * Peer 只发送请求、接收脱敏视图；不做合法性裁决。
 */
import type { Envelope, ErrorNotify, EventBatchDto, GameEventDto, MsgType, ViewSnapshot } from "@guandan/protocol";
import { MsgType as MT } from "@guandan/protocol";
import { newMsgId } from "@guandan/protocol";
import { applyEventBatch, viewFromSnapshot, type TableView } from "../table/view-reducer.js";

export type Listener = (view: TableView | null, info?: { error?: ErrorNotify; phase?: string }) => void;

export interface NetOptions {
  gcUrl: string;
  playUrl: string;
  /** 本地持久化 token（重连恢复会话） */
  getToken: () => string | null;
  setToken: (token: string) => void;
}

type Pending = { resolve: (e: Envelope) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> };

function makeWs(url: string): WebSocket {
  return new WebSocket(url);
}

/** 带请求-响应关联与事件回调的 WebSocket 封装 */
class Channel {
  private ws: WebSocket | null = null;
  private readonly pending = new Map<string, Pending>();
  private closed = false;
  public onEnvelope: ((e: Envelope) => void) | null = null;
  public onClose: (() => void) | null = null;

  public constructor(private readonly url: string) {}

  public connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.closed = false;
      const ws = makeWs(this.url);
      this.ws = ws;
      const t = setTimeout(() => reject(new Error("连接超时")), 10_000);
      ws.onopen = () => {
        clearTimeout(t);
        resolve();
      };
      ws.onerror = () => {
        clearTimeout(t);
        reject(new Error(`无法连接 ${this.url}`));
      };
      ws.onmessage = (ev) => {
        let env: Envelope;
        try {
          env = JSON.parse(String(ev.data)) as Envelope;
        } catch {
          return;
        }
        if (env.replyTo) {
          const p = this.pending.get(env.replyTo);
          if (p) {
            clearTimeout(p.timer);
            this.pending.delete(env.replyTo);
            p.resolve(env);
          }
        }
        this.onEnvelope?.(env);
      };
      ws.onclose = () => {
        for (const p of this.pending.values()) {
          clearTimeout(p.timer);
          p.reject(new Error("连接已断开"));
        }
        this.pending.clear();
        if (!this.closed) this.onClose?.();
      };
    });
  }

  public get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  public send(msgType: MsgType, payload: unknown, extra: Partial<Envelope> = {}): string {
    const msgId = newMsgId();
    const env: Envelope = { msgId, msgType, timestampMs: Date.now(), payload, ...extra };
    this.ws?.send(JSON.stringify(env));
    return msgId;
  }

  public request(msgType: MsgType, payload: unknown, timeoutMs = 8000): Promise<Envelope> {
    return new Promise((resolve, reject) => {
      const msgId = this.send(msgType, payload);
      const timer = setTimeout(() => {
        this.pending.delete(msgId);
        reject(new Error(`请求超时: ${msgType}`));
      }, timeoutMs);
      this.pending.set(msgId, { resolve, reject, timer });
    });
  }

  public close(): void {
    this.closed = true;
    this.ws?.close();
    this.ws = null;
  }
}

export class GameClient {
  private gc: Channel;
  private pc: Channel | null = null;
  private listeners = new Set<Listener>();
  /** Game Center 下行信封的订阅者（房间状态等）。使用列表避免对 Channel.onEnvelope 的覆盖式修补 */
  private readonly gcListeners = new Set<(e: Envelope) => void>();
  public view: TableView | null = null;
  public userId = "";
  public nickname = "";
  /** 用户主动退出比赛：断线时不自动重连（区别于网络抖动） */
  private userExited = false;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private lastEpoch = 0;
  private lastSeqNo = 0;
  private reconnecting = false;
  /** 提示结果回调（UI 高亮候选牌） */
  public onHint: ((candidates: number[][]) => void) | null = null;
  /** 是否正在连接对局服务（开局后进入牌桌的过渡态） */
  public joining = false;

  public constructor(private readonly opts: NetOptions) {
    this.gc = new Channel(opts.gcUrl);
    this.gc.onEnvelope = (e) => this.onGcEnvelope(e);
    this.gc.onClose = () => this.handleDisconnect();
  }

  // ---------- 订阅 ----------

  public subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(info?: { error?: ErrorNotify }): void {
    for (const fn of this.listeners) fn(this.view, info);
  }

  // ---------- 连接 ----------

  public async connect(): Promise<void> {
    this.userExited = false;
    await this.gc.connect();
    const token = this.opts.getToken();
    const resp = await this.gc.request(MT.GC_AUTH_REQ, { nickname: this.nickname || "游客", token: token ?? undefined });
    const p = resp.payload as { ok: boolean; userId: string; token: string; nickname: string };
    if (!p.ok) throw new Error("登录失败");
    this.userId = p.userId;
    this.nickname = p.nickname;
    this.opts.setToken(p.token);
    this.startHeartbeat();
    // 若服务端有进行中的对局，尝试恢复
    const resume = await this.gc.request(MT.GC_RESUME_QUERY_REQ, {});
    const rp = resume.payload as { ok: boolean; playEndpoint?: string; sessionToken?: string; epoch?: number };
    if (rp.ok && rp.playEndpoint && rp.sessionToken) await this.joinPlay(rp.playEndpoint, rp.sessionToken);
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeat = setInterval(() => {
      if (this.gc.connected) this.gc.send(MT.SYS_HEARTBEAT_PING, {});
      if (this.pc?.connected) this.pc.send(MT.SYS_HEARTBEAT_PING, {});
    }, 10_000);
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  // ---------- Game Center ----------

  private onGcEnvelope(e: Envelope): void {
    for (const cb of this.gcListeners) cb(e);
    if (e.msgType === MT.GC_MATCH_FOUND_NOTIFY) {
      const p = e.payload as { playEndpoint: string; sessionToken?: string };
      if (p.sessionToken) {
        this.joining = true;
        this.emit();
        this.joinPlay(p.playEndpoint, p.sessionToken)
          .catch((err) => {
            this.joining = false;
            this.emit({ error: { code: "JOIN_PLAY_FAILED", reason: `进入牌桌失败：${err instanceof Error ? err.message : String(err)}` } });
          })
          .finally(() => {
            this.joining = false;
            this.emit();
          });
      }
    }
  }

  // ---------- Play Center ----------

  /**
   * 连接 Play Center。
   * 对局地址优先使用与页面同源的地址（`opts.playUrl`）：开发代理、反向代理、容器端口映射场景下，
   * 服务端下发的 `playEndpoint` 可能指向客户端不可达的地址（如 ws://localhost:3000）。
   */
  public async joinPlay(playEndpoint: string, sessionToken: string): Promise<void> {
    const url = this.opts.playUrl || playEndpoint;
    this.pc?.close();
    const pc = new Channel(url);
    this.pc = pc;
    pc.onEnvelope = (e) => this.onPcEnvelope(e);
    pc.onClose = () => this.handleDisconnect();
    await pc.connect();
    await pc.request(
      MT.PC_JOIN_SESSION_REQ,
      { userId: this.userId, sessionToken, lastEpoch: this.lastEpoch || undefined, lastSeqNo: this.lastSeqNo || undefined },
      10_000,
    );
  }

  private onPcEnvelope(e: Envelope): void {
    const epoch = e.epoch ?? this.view?.epoch ?? 0;
    switch (e.msgType) {
      case MT.PC_GAME_SNAPSHOT: {
        const snap = e.payload as ViewSnapshot;
        this.view = viewFromSnapshot(snap, this.view);
        this.lastEpoch = snap.epoch;
        this.lastSeqNo = snap.lastSeqNo;
        this.emit();
        return;
      }
      case MT.PC_EVENT_BATCH: {
        if (!this.view) {
          // 尚无基线：请求全量快照
          this.pc?.send(MT.PC_RESYNC_REQ, { lastSeq: 0 });
          return;
        }
        const batch = e.payload as EventBatchDto;
        const r = applyEventBatch(this.view, batch.events, epoch);
        if (r.kind === "applied") {
          this.view = r.view;
          this.lastSeqNo = r.view.appliedSeqNo;
          this.emit();
        } else if (r.kind === "gap") {
          this.pc?.send(MT.PC_EVENT_GAP_REQ, { fromSeq: r.fromSeq, toSeq: r.toSeq }, { epoch: this.view.epoch });
        } else if (r.kind === "need-snapshot") {
          this.pc?.send(MT.PC_RESYNC_REQ, { lastSeq: this.view.appliedSeqNo });
        }
        return;
      }
      case MT.PC_HINT_RESP: {
        const p = e.payload as { ok: boolean; candidates: number[][] };
        if (p.ok) this.setHintCandidates(p.candidates);
        else this.onHint?.([]);
        return;
      }
      case MT.PC_ERROR_NOTIFY: {
        const err = e.payload as ErrorNotify;
        if (this.view) this.view = { ...this.view, lastError: err, pending: false };
        this.emit({ error: err });
        return;
      }
      default:
        return;
    }
  }

  // ---------- 操作 ----------

  private requireView(): TableView {
    if (!this.view) throw new Error("尚未加入对局");
    return this.view;
  }

  private markPending(): void {
    if (this.view) this.view = { ...this.view, pending: true, lastError: null };
  }

  public playCards(cardIds: number[]): void {
    const v = this.requireView();
    // 只发送当前手牌中确实存在的牌，防止因视图延迟把已打出的牌再次发送
    const handIds = new Set(v.snapshot.myHand.map((c) => c.id));
    const valid = cardIds.filter((id) => handIds.has(id));
    if (valid.length !== cardIds.length) this.setSelection(valid);
    if (valid.length === 0) return;
    this.markPending();
    this.pc?.send(MT.PC_PLAY_CARDS_REQ, { isPass: false, cardIds: valid, turnSeq: v.snapshot.table.turnSeq }, { seatNo: v.snapshot.viewerSeat });
  }

  public pass(): void {
    const v = this.requireView();
    this.markPending();
    this.pc?.send(MT.PC_PLAY_CARDS_REQ, { isPass: true, cardIds: [], turnSeq: v.snapshot.table.turnSeq }, { seatNo: v.snapshot.viewerSeat });
  }

  public submitTribute(cardId: number): void {
    const v = this.requireView();
    this.markPending();
    this.pc?.send(MT.PC_TRIBUTE_REQ, { cardId, turnSeq: v.snapshot.table.turnSeq }, { seatNo: v.snapshot.viewerSeat });
  }

  public submitReturn(cardId: number): void {
    const v = this.requireView();
    this.markPending();
    this.pc?.send(MT.PC_RETURN_TRIBUTE_REQ, { cardId, turnSeq: v.snapshot.table.turnSeq }, { seatNo: v.snapshot.viewerSeat });
  }

  public toggleHostage(enable: boolean): void {
    const v = this.requireView();
    this.pc?.send(MT.PC_HOSTAGE_TOGGLE_REQ, { enable }, { seatNo: v.snapshot.viewerSeat });
  }

  public startNextRound(): void {
    this.pc?.send(MT.PC_START_NEXT_ROUND_REQ, {});
  }

  private hintCandidates: number[][] = [];
  private hintIndex = 0;
  private hintKey = "";

  /**
   * 一键提示：服务端返回按“最小代价压制”排序的候选牌组；首次点击选中第 1 组，
   * 在同一回合内再次点击则依次切换到下一组（循环）。
   */
  public requestHint(): void {
    const v = this.view;
    const key = v ? `${v.epoch}:${v.appliedSeqNo}:${v.snapshot.table.turnSeq}:${v.snapshot.myHand.map((c) => c.id).join(",")}` : "";
    if (v && key === this.hintKey && this.hintCandidates.length > 0) {
      this.hintIndex = (this.hintIndex + 1) % this.hintCandidates.length;
      this.applyHint();
      return;
    }
    this.hintKey = key;
    this.hintIndex = 0;
    this.hintCandidates = [];
    this.pc?.send(MT.PC_HINT_REQ, {});
  }

  /** 记录服务端返回的全部候选，供同一回合内循环切换 */
  public setHintCandidates(candidates: number[][]): void {
    this.hintCandidates = candidates;
    this.hintIndex = 0;
    this.applyHint();
  }

  /** 把当前提示候选设为“已选中”（核心行为由 GameClient 保证，不依赖 UI 回调），并通知 UI 高亮 */
  private applyHint(): void {
    const pick = this.hintCandidates[this.hintIndex] ?? [];
    if (pick.length > 0) this.setSelection(pick);
    this.onHint?.(pick.length > 0 ? [pick] : []);
  }

  public setSelection(ids: number[]): void {
    if (this.view) this.view = { ...this.view, selectedIds: ids };
    this.emit();
  }

  public clearError(): void {
    if (this.view?.lastError) {
      this.view = { ...this.view, lastError: null };
      this.emit();
    }
  }

  // ---------- 大厅操作（直接返回响应） ----------

  public createRoom(roomKind: "FRIEND" | "RANKED", ruleConfig?: Record<string, unknown>): Promise<Envelope> {
    return this.gc.request(MT.GC_ROOM_CREATE_REQ, { roomKind, ruleConfig });
  }

  public joinRoom(roomCode: string): Promise<Envelope> {
    return this.gc.request(MT.GC_ROOM_JOIN_REQ, { roomCode });
  }

  public leaveRoom(): Promise<Envelope> {
    return this.gc.request(MT.GC_ROOM_LEAVE_REQ, {});
  }

  public setReady(ready: boolean): Promise<Envelope> {
    return this.gc.request(MT.GC_ROOM_READY_REQ, { ready });
  }

  public addBot(seatNo: number, difficulty: "EASY" | "MEDIUM" | "MASTER"): Promise<Envelope> {
    return this.gc.request(MT.GC_ADD_BOT_REQ, { seatNo, difficulty });
  }

  /** 更新昵称（服务端同步账号、房间座位与进行中的对局） */
  public async updateNickname(nickname: string): Promise<string> {
    const resp = await this.gc.request(MT.GC_PROFILE_UPDATE_REQ, { nickname });
    const p = resp.payload as { ok: boolean; nickname?: string; error?: string };
    if (!p.ok || !p.nickname) throw new Error(p.error ?? "昵称更新失败");
    this.nickname = p.nickname;
    return p.nickname;
  }

  public removeBot(seatNo: number): Promise<Envelope> {
    return this.gc.request(MT.GC_ADD_BOT_REQ, { seatNo, difficulty: "EASY", remove: true });
  }

  public startRoom(firstLeaderSeat?: number): Promise<Envelope> {
    return this.gc.request(MT.GC_ROOM_START_REQ, { firstLeaderSeat });
  }

  public enqueueMatch(mode: "CASUAL" | "RANKED"): Promise<Envelope> {
    return this.gc.request(MT.GC_MATCH_ENQUEUE_REQ, { mode });
  }

  public queryStats(): Promise<Envelope> {
    return this.gc.request(MT.GC_STATS_QUERY_REQ, {});
  }

  public queryReplay(code: string): Promise<Envelope> {
    return this.gc.request(MT.GC_REPLAY_QUERY_REQ, { code });
  }

  /** 我最近的对局记录列表 */
  public listMyReplays(): Promise<Envelope> {
    return this.gc.request(MT.GC_REPLAY_QUERY_REQ, {});
  }

  // ==================== 账户系统（doc/account-system-design.md §四） ====================

  /**
   * 账号密码注册（默认通道）。guestToken=当前游客会话：注册成功后服务端自动合并战绩并失效旧会话。
   * 成功后更新本地 userId/token/nickname 并返回。
   */
  public async registerWithPassword(account: string, password: string, nickname?: string): Promise<{ userId: string; nickname: string }> {
    const resp = await this.gc.request(MT.GC_REGISTER_REQ, {
      account,
      password,
      nickname: nickname || undefined,
      guestUserId: this.userId || undefined,
      guestToken: this.opts.getToken() || undefined,
    });
    const p = resp.payload as { ok: boolean; userId: string; token: string; nickname: string; error?: string };
    if (!p.ok) throw new Error(p.error ?? "注册失败");
    this.userId = p.userId;
    this.nickname = p.nickname;
    this.opts.setToken(p.token);
    this.emit();
    return { userId: p.userId, nickname: p.nickname };
  }

  /** 账号密码登录（替换当前游客会话；本地 token 更新为服务端签发的新票据） */
  public async loginWithPassword(account: string, password: string): Promise<{ userId: string; nickname: string }> {
    const resp = await this.gc.request(MT.GC_PASSWORD_LOGIN_REQ, { account, password });
    const p = resp.payload as { ok: boolean; userId: string; token: string; nickname: string; error?: string };
    if (!p.ok) throw new Error(p.error ?? "登录失败");
    this.userId = p.userId;
    this.nickname = p.nickname;
    this.opts.setToken(p.token);
    this.emit();
    return { userId: p.userId, nickname: p.nickname };
  }

  /** 登录态修改密码（服务端撤销其它会话，保留当前） */
  public async changePassword(oldPassword: string, newPassword: string): Promise<void> {
    const resp = await this.gc.request(MT.GC_PASSWORD_CHANGE_REQ, { oldPassword, newPassword });
    const p = resp.payload as { ok: boolean; error?: string };
    if (!p.ok) throw new Error(p.error ?? "修改失败");
  }

  /** 个人中心聚合：资料 + 段位 + 战绩 */
  public async fetchProfile(): Promise<{ isGuest: boolean; nickname: string; rank: { points: number; tier: string; division: number } | null; stats: { totalMatches: number; wins: number; rankedWins: number; doubleDownRounds: number } | null }> {
    const resp = await this.gc.request(MT.GC_PROFILE_REQ, {});
    const p = resp.payload as { ok: boolean; profile?: { isGuest: boolean; nickname: string }; rank?: { points: number; tier: string; division: number } | null; stats?: { totalMatches: number; wins: number; rankedWins: number; doubleDownRounds: number } | null; error?: string };
    if (!p.ok || !p.profile) throw new Error(p.error ?? "获取失败");
    return { isGuest: p.profile.isGuest, nickname: p.profile.nickname, rank: p.rank ?? null, stats: p.stats ?? null };
  }

  /** 已绑定登录方式列表 */
  public async fetchIdentities(): Promise<Array<{ identityId: string; kind: string; display: string }>> {
    const resp = await this.gc.request(MT.GC_BIND_LIST_REQ, {});
    const p = resp.payload as { ok: boolean; identities?: Array<{ identityId: string; kind: string; display: string }> };
    return p.identities ?? [];
  }

  /** 解绑一种登录方式 */
  public async unbind(identityId: string): Promise<void> {
    const resp = await this.gc.request(MT.GC_UNBIND_REQ, { identityId });
    const p = resp.payload as { ok: boolean; error?: string };
    if (!p.ok) throw new Error(p.error ?? "解绑失败");
  }

  public onRoomState(cb: (room: unknown) => void): () => void {
    return this.subscribeGc((e) => {
      if (e.msgType === MT.GC_ROOM_STATE_SYNC) cb(e.payload);
    });
  }

  /** 订阅 Game Center 下行信封；返回取消函数，可安全地多次订阅/取消 */
  public subscribeGc(cb: (e: Envelope) => void): () => void {
    this.gcListeners.add(cb);
    return () => {
      this.gcListeners.delete(cb);
    };
  }

  // ---------- 断线 ----------

  private handleDisconnect(): void {
    if (this.userExited) return;
    if (this.reconnecting) return;
    this.reconnecting = true;
    this.stopHeartbeat();
    const retry = async (attempt: number): Promise<void> => {
      try {
        await this.connect();
        this.reconnecting = false;
        return;
      } catch {
        if (attempt >= 5) {
          this.reconnecting = false;
          this.emit({ error: { code: "DISCONNECTED", reason: "网络连接已断开，请手动重连" } });
          return;
        }
        setTimeout(() => void retry(attempt + 1), Math.min(8000, 500 * 2 ** attempt));
      }
    };
    setTimeout(() => void retry(0), 300);
  }

  public get isConnected(): boolean {
    return this.gc.connected && (this.pc ? this.pc.connected : true);
  }

  /** 退出本场比赛：主动断开 GC/PC 连接（服务端把对局座位交给电脑托管）。 */
  public exitMatch(): void {
    this.userExited = true;
    this.stopHeartbeat();
    this.gc.close();
    this.pc?.close();
    this.pc = null;
    this.view = null;
    this.emit();
  }

  public dispose(): void {
    this.stopHeartbeat();
    this.gc.close();
    this.pc?.close();
    this.listeners.clear();
    this.gcListeners.clear();
    this.joining = false;
  }
}
