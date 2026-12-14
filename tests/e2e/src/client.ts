/**
 * E2E 测试用客户端：模拟一个 Web 端（Game Center WS + Play Center WS 双通道）。
 * 它实现了与 apps/client-web 相同的 (epoch, seqNo) 追帧规则，用于验证服务端协议。
 */
import WebSocket from "ws";
import type { Envelope, EventBatchDto, GameEventDto, MsgType, ViewSnapshot } from "@guandan/protocol";
import { applyEventBatch, viewFromSnapshot, type TableView } from "@guandan/client-web";
import { MsgType as MT } from "@guandan/protocol";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

type Handler = (e: Envelope) => void;

class Channel {
  private ws!: WebSocket;
  private readonly handlers: Handler[] = [];
  private waiters: Array<{ pred: (e: Envelope) => boolean; resolve: (e: Envelope) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }> = [];
  private msgQueue: Envelope[] = [];

  public constructor(private readonly url: string) {}

  public connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.url);
      this.ws.on("open", () => resolve());
      this.ws.on("error", (err) => reject(err instanceof Error ? err : new Error(String(err))));
      this.ws.on("message", (raw) => {
        const env = JSON.parse(raw.toString()) as Envelope;
        for (const h of this.handlers) h(env);
        // 先匹配等待者
        for (let i = 0; i < this.waiters.length; i++) {
          const w = this.waiters[i]!;
          if (w.pred(env)) {
            clearTimeout(w.timer);
            this.waiters.splice(i, 1);
            w.resolve(env);
            return;
          }
        }
        this.msgQueue.push(env);
      });
    });
  }

  public send(msgType: MsgType, payload: unknown, extra: Partial<Envelope> = {}): string {
    const msgId = Math.random().toString(36).slice(2);
    this.ws.send(JSON.stringify({ msgId, msgType, timestampMs: Date.now(), payload, ...extra }));
    return msgId;
  }

  public request(msgType: MsgType, payload: unknown, timeoutMs = 5000): Promise<Envelope> {
    const msgId = this.send(msgType, payload);
    return this.wait((e) => e.replyTo === msgId, timeoutMs, `response of ${msgType}`);
  }

  /** 等待满足条件的消息（先检查已排队的） */
  public wait(pred: (e: Envelope) => boolean, timeoutMs = 5000, what = "message"): Promise<Envelope> {
    const idx = this.msgQueue.findIndex(pred);
    if (idx >= 0) return Promise.resolve(this.msgQueue.splice(idx, 1)[0]!);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== entry);
        reject(new Error(`timeout waiting ${what}`));
      }, timeoutMs);
      const entry = { pred, resolve, reject, timer };
      this.waiters.push(entry);
    });
  }

  public on(h: Handler): void {
    this.handlers.push(h);
  }

  public get open(): boolean {
    return this.ws.readyState === WebSocket.OPEN;
  }

  public close(): void {
    this.ws.close();
  }
}

export class E2EClient {
  public gc!: Channel;
  public pc: Channel | null = null;
  public userId = "";
  public nickname = "";
  public token = "";
  public tableView: TableView | null = null;
  public view: ViewSnapshot | null = null;
  public appliedSeqNo = 0;
  public epoch = 0;
  public errors: Array<{ code: string; reason: string }> = [];
  public snapshots: ViewSnapshot[] = [];
  public events: GameEventDto[] = [];
  private gcUrl: string;
  private playUrl: string;

  public constructor(server: Server, nickname: string, token = "") {
    const addr = server.address() as AddressInfo;
    this.gcUrl = `ws://127.0.0.1:${addr.port}/ws`;
    this.playUrl = `ws://127.0.0.1:${addr.port}/ws/play`;
    this.nickname = nickname;
    this.token = token;
  }

  public async login(): Promise<void> {
    this.gc = new Channel(this.gcUrl);
    await this.gc.connect();
    const resp = await this.gc.request(MT.GC_AUTH_REQ, { nickname: this.nickname, token: this.token || undefined });
    const p = resp.payload as { ok: boolean; userId: string; token: string; nickname: string };
    if (!p.ok) throw new Error("auth failed");
    this.userId = p.userId;
    this.token = p.token;
    this.nickname = p.nickname;
    // 若有进行中的对局则恢复
    const resume = await this.gc.request(MT.GC_RESUME_QUERY_REQ, {});
    const rp = resume.payload as { ok: boolean; playEndpoint?: string; sessionToken?: string };
    if (rp.ok && rp.sessionToken) await this.joinPlay(rp.sessionToken);
  }

  /** 等待 MATCH_FOUND 中的 token 并连接 Play Center */
  public async awaitMatchAndJoin(timeoutMs = 8000): Promise<void> {
    const env = await this.gc.wait((e) => e.msgType === MT.GC_MATCH_FOUND_NOTIFY && !!(e.payload as { sessionToken?: string }).sessionToken, timeoutMs, "GC_MATCH_FOUND_NOTIFY");
    const token = (env.payload as { sessionToken: string }).sessionToken;
    await this.joinPlay(token);
    await this.waitSnapshot();
  }

  public async joinPlay(sessionToken: string): Promise<void> {
    this.pc?.close();
    this.pc = new Channel(this.playUrl);
    this.pc.on((e) => this.onPc(e));
    await this.pc.connect();
    await this.pc.request(MT.PC_JOIN_SESSION_REQ, { userId: this.userId, sessionToken, lastEpoch: this.epoch || undefined, lastSeqNo: this.appliedSeqNo || undefined }, 8000);
  }

  private onPc(e: Envelope): void {
    if (e.msgType === MT.PC_GAME_SNAPSHOT) {
      const snap = e.payload as ViewSnapshot;
      this.tableView = viewFromSnapshot(snap, this.tableView);
      this.view = this.tableView.snapshot;
      this.epoch = snap.epoch;
      this.appliedSeqNo = snap.lastSeqNo;
      this.snapshots.push(snap);
    } else if (e.msgType === MT.PC_EVENT_BATCH) {
      if (!this.tableView) {
        this.pc!.send(MT.PC_RESYNC_REQ, { lastSeq: 0 });
        return;
      }
      const batch = e.payload as EventBatchDto;
      const r = applyEventBatch(this.tableView, batch.events, e.epoch ?? this.epoch);
      if (r.kind === "applied") {
        this.tableView = r.view;
        this.view = r.view.snapshot;
        this.appliedSeqNo = r.view.appliedSeqNo;
        for (const ev of batch.events) if (this.events[this.events.length - 1]?.seqNo !== ev.seqNo) this.events.push(ev);
      } else if (r.kind === "gap") {
        this.pc!.send(MT.PC_EVENT_GAP_REQ, { fromSeq: r.fromSeq, toSeq: r.toSeq }, { epoch: this.epoch });
      } else if (r.kind === "need-snapshot") {
        this.pc!.send(MT.PC_RESYNC_REQ, { lastSeq: this.appliedSeqNo });
      }
    } else if (e.msgType === MT.PC_ERROR_NOTIFY) {
      this.errors.push(e.payload as { code: string; reason: string });
    }
  }

  public waitSnapshot(timeoutMs = 5000): Promise<ViewSnapshot> {
    return new Promise((resolve, reject) => {
      const t0 = Date.now();
      const tick = (): void => {
        if (this.view && this.view.myHand.length > 0) return resolve(this.view);
        if (Date.now() - t0 > timeoutMs) return reject(new Error("timeout waiting snapshot"));
        setTimeout(tick, 20);
      };
      tick();
    });
  }

  /** 等待视图满足条件 */
  public waitView(pred: (v: ViewSnapshot) => boolean, timeoutMs = 30_000, what = "view condition"): Promise<ViewSnapshot> {
    return new Promise((resolve, reject) => {
      const t0 = Date.now();
      const tick = (): void => {
        if (this.view && pred(this.view)) return resolve(this.view);
        if (Date.now() - t0 > timeoutMs) return reject(new Error(`timeout waiting ${what}; state=${this.view?.roundState.roundState} turn=${this.view?.table.currentTurnSeat} seq=${this.appliedSeqNo}`));
        setTimeout(tick, 20);
      };
      tick();
    });
  }

  public get viewerSeat(): number {
    return this.view?.viewerSeat ?? -1;
  }

  public isMyTurn(): boolean {
    return !!this.view && this.view.table.currentTurnSeat === this.view.viewerSeat && this.view.matchInfo.matchState === "MATCH_ACTIVE";
  }

  /** 简单策略出牌：自由出最小牌型；跟牌出能压的最小牌型否则不出。发送后等待轮次推进，避免重复发送 */
  public async actTurn(): Promise<void> {
    const v = this.view!;
    const sentTurnSeq = v.table.turnSeq;
    await this.sendAct(v);
    await this.waitTurnChange(sentTurnSeq);
  }

  /** 进贡/还贡：选择服务端给定的合法牌中的第一张 */
  public async actTribute(): Promise<void> {
    const v = this.view!;
    const sentTurnSeq = v.table.turnSeq;
    if (v.roundState.roundState === "R_TRIBUTE_WAIT") {
      const id = v.roundState.tribute.eligibleTributeIds[0]!;
      this.pc!.send(MT.PC_TRIBUTE_REQ, { cardId: id, turnSeq: sentTurnSeq });
    } else {
      const id = v.roundState.tribute.eligibleReturnIds[0]!;
      this.pc!.send(MT.PC_RETURN_TRIBUTE_REQ, { cardId: id, turnSeq: sentTurnSeq });
    }
    await this.waitTurnChange(sentTurnSeq);
  }

  private waitTurnChange(sentTurnSeq: number, timeoutMs = 15_000): Promise<void> {
    return new Promise((resolve, reject) => {
      const t0 = Date.now();
      const tick = (): void => {
        const v = this.view;
        if (v && (v.table.turnSeq !== sentTurnSeq || v.matchInfo.matchState !== "MATCH_ACTIVE" || v.roundState.roundState === "R_ROUND_OVER")) return resolve();
        if (Date.now() - t0 > timeoutMs) return reject(new Error("timeout waiting turn change"));
        setTimeout(tick, 10);
      };
      tick();
    });
  }

  private async sendAct(v: ViewSnapshot): Promise<void> {
    const hand = v.myHand;
    if (hand.length === 0) return;
    const { enumerateLegalMoves } = await import("@guandan/play-center-core");
    const prevSeat = v.table.lastTrickWinnerSeat;
    const prev = prevSeat === null || prevSeat === v.viewerSeat ? null : v.table.lastTrickPattern;
    const coreHand = hand.map((c) => ({ id: c.id, suit: c.suit, rank: c.rank, weight: c.weight, isWild: c.isWild }));
    const moves = enumerateLegalMoves(coreHand, prev ? { type: prev.type as never, mainWeight: prev.mainWeight, length: prev.length, cards: [] } : null, v.matchInfo.levelRank);
    if (moves.length === 0) {
      this.pc!.send(MT.PC_PLAY_CARDS_REQ, { isPass: true, cardIds: [], turnSeq: v.table.turnSeq });
    } else {
      const pick = moves[0]!;
      this.pc!.send(MT.PC_PLAY_CARDS_REQ, { isPass: false, cardIds: pick.cards.map((c) => c.id), turnSeq: v.table.turnSeq });
    }
  }

  /** 是否轮到我进贡/还贡 */
  public isMyTributeTurn(): boolean {
    const v = this.view;
    if (!v) return false;
    if (v.matchInfo.matchState !== "MATCH_ACTIVE") return false;
    const t = v.roundState.tribute;
    if (v.roundState.roundState === "R_TRIBUTE_WAIT") return t.eligibleTributeIds.length > 0 && t.pendingGivers.includes(v.viewerSeat);
    if (v.roundState.roundState === "R_RETURN_TRIBUTE_WAIT") return t.eligibleReturnIds.length > 0 && t.pendingReceivers.includes(v.viewerSeat);
    return false;
  }

  /** 是否需要我点“开始下一局” */
  public needsNextRound(): boolean {
    return !!this.view && this.view.roundState.roundState === "R_ROUND_OVER" && this.view.matchInfo.matchState === "MATCH_ACTIVE";
  }

  public close(): void {
    this.gc?.close();
    this.pc?.close();
  }
}
