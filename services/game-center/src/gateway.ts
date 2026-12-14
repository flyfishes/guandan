/**
 * Game Center HTTP + WebSocket 网关。
 *
 * WebSocket：GC_AUTH_REQ → 后续房间/匹配消息。
 * HTTP：
 *   GET  /healthz           健康检查
 *   GET  /api/replay/:code  回放查询（任意人输入回放码可看上帝视角）
 *   GET  /api/stats/:userId 战绩查询
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { assertEnvelope, type AuthReq, type Envelope, type MsgType } from "@guandan/protocol";
import { MsgType as MT } from "@guandan/protocol";
import type { GameCenterService } from "./game-center-service.js";

export interface GatewayOptions {
  service: GameCenterService;
  staticDir?: string;
  port: number;
  host?: string;
  /** 为 true 时不关闭底层 http server（由外部管理） */
  sharedServer?: boolean;
}

interface Client {
  ws: WebSocket;
  userId: string | null;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export class GameCenterGateway {
  private readonly server: Server;
  private readonly wss: WebSocketServer;
  private readonly clients = new Map<WebSocket, Client>();
  public onClientCountChange: ((n: number) => void) | null = null;

  public constructor(
    private readonly opts: GatewayOptions,
    existingServer?: Server,
  ) {
    this.server = existingServer ?? createServer((req, res) => this.onHttp(req, res));
    // noServer 模式：与 Play Center 网关共享同一 httpServer，按路径分发 upgrade
    this.wss = new WebSocketServer({ noServer: true });
    this.wss.on("connection", (ws) => this.onConnection(ws));
    this.server.on("upgrade", (req, socket, head) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname !== "/ws") return;
      this.wss.handleUpgrade(req, socket, head, (ws) => this.wss.emit("connection", ws, req));
    });
  }

  /** 复用已有 httpServer 时，由外部处理 HTTP；此方法挂载 API 路由到该 server 的 request 事件 */
  public mountHttp(): (req: IncomingMessage, res: ServerResponse) => Promise<boolean> {
    return (req, res) => this.onHttp(req, res);
  }

  public listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.opts.port, this.opts.host ?? "0.0.0.0", () => resolve());
    });
  }

  public get address(): { port: number; host: string } {
    const addr = this.server.address() as { port: number; address: string };
    return { port: addr.port, host: addr.address };
  }

  public close(): void {
    for (const ws of this.clients.keys()) {
      try {
        ws.close(1001, "shutdown");
      } catch {
        /* ignore */
      }
    }
    this.clients.clear();
    this.wss.close();
    if (!this.opts.sharedServer) this.server.close();
  }

  private onConnection(ws: WebSocket): void {
    const client: Client = { ws, userId: null };
    this.clients.set(ws, client);
    this.onClientCountChange?.(this.clients.size);
    const send = (msgType: MsgType, payload: unknown, extra: Record<string, unknown> = {}): void => {
      if (ws.readyState !== ws.OPEN) return;
      ws.send(JSON.stringify({ msgId: "", msgType, timestampMs: Date.now(), payload, ...extra }));
    };
    ws.on("message", (raw) => {
      void (async () => {
        let env: Envelope;
        try {
          env = JSON.parse(raw.toString()) as Envelope;
          assertEnvelope(env);
        } catch (err) {
          send(MT.SYS_ERROR_NOTIFY, { code: "PROTOCOL_ERROR", reason: err instanceof Error ? err.message : String(err) });
          return;
        }
        try {
          await this.handleMessage(client, env, send);
        } catch (err) {
          send(MT.SYS_ERROR_NOTIFY, { code: "INTERNAL_ERROR", reason: err instanceof Error ? err.message : String(err) });
        }
      })();
    });
    ws.on("close", () => {
      if (client.userId) this.opts.service.disconnect(client.userId);
      this.clients.delete(ws);
      this.onClientCountChange?.(this.clients.size);
    });
  }

  private async handleMessage(client: Client, env: Envelope, send: (m: MsgType, p: unknown, e?: Record<string, unknown>) => void): Promise<void> {
    const svc = this.opts.service;
    const reply = (msgType: MsgType, payload: unknown): void => {
      send(msgType, payload, { replyTo: env.msgId, ...(client.userId ? { senderId: client.userId } : {}) });
    };
    if (env.msgType === MT.SYS_HEARTBEAT_PING) {
      reply(MT.SYS_HEARTBEAT_PONG, { t: Date.now() });
      return;
    }
    // ---- 账户系统（doc/account-system-design.md §四）：注册/登录无需登录态 ----
    if (env.msgType === MT.GC_REGISTER_REQ) {
      const p = env.payload as { account: string; password: string; nickname?: string; guestUserId?: string; guestToken?: string };
      const r = await svc.auth.register({ ...p, deviceLabel: "Web" });
      if (!r.ok) {
        send(MT.GC_REGISTER_RESP, { ok: false, userId: "", token: "", nickname: "", error: r.error }, { replyTo: env.msgId });
        return;
      }
      client.userId = r.userId;
      svc.attachSession(r.userId, (m, pl, e) => send(m as MsgType, pl, { ...(e ?? {}), senderId: r.userId }));
      send(MT.GC_REGISTER_RESP, { ok: true, userId: r.userId, token: r.token, nickname: r.nickname, isNew: r.isNew }, { replyTo: env.msgId, senderId: r.userId });
      return;
    }
    if (env.msgType === MT.GC_PASSWORD_LOGIN_REQ) {
      const p = env.payload as { account: string; password: string };
      const r = await svc.auth.loginWithPassword(p.account, p.password, "Web");
      if (!r.ok) {
        send(MT.GC_PASSWORD_LOGIN_RESP, { ok: false, userId: "", token: "", nickname: "", error: r.error }, { replyTo: env.msgId });
        return;
      }
      client.userId = r.userId;
      svc.attachSession(r.userId, (m, pl, e) => send(m as MsgType, pl, { ...(e ?? {}), senderId: r.userId }));
      send(MT.GC_PASSWORD_LOGIN_RESP, { ok: true, userId: r.userId, token: r.token, nickname: r.nickname }, { replyTo: env.msgId, senderId: r.userId });
      return;
    }
    if (env.msgType === MT.GC_AUTH_REQ) {
      const sessionSend = (m: string, p: unknown, e?: Record<string, unknown>) =>
        send(m as MsgType, p, { ...(e ?? {}), ...(client.userId ? { senderId: client.userId } : {}) });
      const resp = svc.authenticate(env.payload as AuthReq, sessionSend, "WEB");
      client.userId = resp.userId;
      reply(MT.GC_AUTH_RESP, resp);
      return;
    }
    // ---- 以下均为登录态操作（doc/account-system-design.md §四）----
    if (!client.userId) {
      send(MT.SYS_ERROR_NOTIFY, { code: "NOT_AUTHED", reason: "请先登录" }, { replyTo: env.msgId });
      return;
    }
    const uid = client.userId;
    if (env.msgType === MT.GC_PASSWORD_CHANGE_REQ) {
      const p = env.payload as { oldPassword: string; newPassword: string };
      const r = await svc.auth.changePassword(uid, p.oldPassword, p.newPassword, env.msgId);
      send(MT.GC_PASSWORD_CHANGE_RESP, { ok: r.ok, error: r.error }, { replyTo: env.msgId });
      return;
    }
    if (env.msgType === MT.GC_PROFILE_REQ) {
      const profile = svc.store.getProfile(uid);
      const rank = svc.store.getRank(uid);
      const stats = svc.queryStats(uid);
      send(MT.GC_PROFILE_RESP, {
        ok: !!profile,
        profile: profile ? { userId: profile.userId, nickname: profile.nickname, isGuest: profile.isGuest, createdAt: profile.createdAt } : null,
        rank: rank ? { points: rank.points, tier: rank.tier, division: rank.division, seasonId: rank.seasonId } : null,
        stats,
      }, { replyTo: env.msgId });
      return;
    }
    if (env.msgType === MT.GC_BIND_LIST_REQ) {
      send(MT.GC_BIND_LIST_RESP, { ok: true, identities: svc.auth.listIdentities(uid) }, { replyTo: env.msgId });
      return;
    }
    if (env.msgType === MT.GC_UNBIND_REQ) {
      const p = env.payload as { identityId: string };
      const r = svc.auth.unbind(uid, p.identityId);
      send(MT.GC_UNBIND_RESP, { ok: r.ok, error: r.error }, { replyTo: env.msgId });
      return;
    }
    switch (env.msgType) {
      case MT.GC_ROOM_CREATE_REQ: {
        const p = env.payload as { roomKind: "FRIEND" | "RANKED"; ruleConfig?: never };
        reply(MT.GC_ROOM_STATE_SYNC, svc.createRoom(uid, p.roomKind, p.ruleConfig));
        return;
      }
      case MT.GC_ROOM_JOIN_REQ: {
        const p = env.payload as { roomCode: string };
        const r = svc.joinRoom(uid, p.roomCode);
        reply(r.ok ? MT.GC_ROOM_STATE_SYNC : MT.SYS_ERROR_NOTIFY, r.ok ? r.room : { code: "JOIN_FAILED", reason: r.error });
        return;
      }
      case MT.GC_ROOM_LEAVE_REQ: {
        svc.leaveRoom(uid);
        reply(MT.GC_ROOM_STATE_SYNC, { left: true });
        return;
      }
      case MT.GC_ROOM_READY_REQ: {
        const p = env.payload as { ready: boolean };
        const r = svc.setReady(uid, p.ready);
        reply(r.ok ? MT.GC_ROOM_STATE_SYNC : MT.SYS_ERROR_NOTIFY, r.ok ? r.room : { code: "READY_FAILED", reason: r.error });
        return;
      }
      case MT.GC_ADD_BOT_REQ: {
        const p = env.payload as { seatNo: number; difficulty: "EASY" | "MEDIUM" | "MASTER"; remove?: boolean };
        const r = p.remove ? svc.removeBot(uid, p.seatNo) : svc.addBot(uid, p.seatNo, p.difficulty);
        reply(r.ok ? MT.GC_ROOM_STATE_SYNC : MT.SYS_ERROR_NOTIFY, r.ok ? r.room : { code: "ADD_BOT_FAILED", reason: r.error });
        return;
      }
      case MT.GC_ROOM_START_REQ: {
        const p = env.payload as { firstLeaderSeat?: number };
        const r = svc.startRoom(uid, p.firstLeaderSeat);
        reply(r.ok ? MT.GC_MATCH_FOUND_NOTIFY : MT.SYS_ERROR_NOTIFY, r.ok ? { ...r.match, sessionToken: undefined } : { code: "START_FAILED", reason: r.error });
        return;
      }
      case MT.GC_PROFILE_UPDATE_REQ: {
        const p = env.payload as { nickname: string };
        const r = svc.updateNickname(uid, p.nickname);
        reply(MT.GC_PROFILE_UPDATE_RESP, { ok: r.ok, nickname: r.nickname, error: r.error });
        return;
      }
      case MT.GC_MATCH_ENQUEUE_REQ: {
        const p = env.payload as { mode: "CASUAL" | "RANKED" };
        const r = svc.enqueueMatch(uid, p.mode);
        reply(MT.SYS_ERROR_NOTIFY, r.ok ? { code: "QUEUED", reason: "已加入匹配队列" } : { code: "QUEUE_FAILED", reason: r.error });
        return;
      }
      case MT.GC_RESUME_QUERY_REQ: {
        reply(MT.GC_RESUME_QUERY_RESP, svc.queryResume(uid));
        return;
      }
      case MT.GC_STATS_QUERY_REQ: {
        const stats = svc.queryStats(uid);
        reply(MT.GC_STATS_QUERY_RESP, { ok: !!stats, stats, error: stats ? undefined : "无战绩" });
        return;
      }
      case MT.GC_REPLAY_QUERY_REQ: {
        const p = env.payload as { code?: string; matchId?: string };
        if (p.code) svc.queryReplay(p.code).then((r) => reply(MT.GC_REPLAY_QUERY_RESP, { ok: !!r, replay: r }));
        else reply(MT.GC_REPLAY_QUERY_RESP, { ok: true, replays: svc.listReplays(uid) });
        return;
      }
      default:
        reply(MT.SYS_ERROR_NOTIFY, { code: "UNSUPPORTED", reason: `不支持的消息类型 ${env.msgType}` });
    }
  }

  private async onHttp(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const json = (status: number, body: unknown): void => {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(body));
    };
    try {
      if (url.pathname === "/healthz") {
        json(200, { ok: true, clients: this.clients.size });
        return true;
      }
      if (url.pathname.startsWith("/api/replay/")) {
        const code = url.pathname.slice("/api/replay/".length);
        const r = await this.opts.service.queryReplay(code);
        json(r ? 200 : 404, r ?? { ok: false, error: "回放不存在" });
        return true;
      }
      if (url.pathname.startsWith("/api/stats/")) {
        const uid = url.pathname.slice("/api/stats/".length);
        const s = this.opts.service.queryStats(uid);
        json(s ? 200 : 404, s ?? { ok: false, error: "用户不存在" });
        return true;
      }
      if (url.pathname === "/api/match/end" && req.method === "POST") {
        // 供 Play Center 独立部署时回调（一阶段同进程直连，不需要）
        json(200, { ok: true });
        return true;
      }
      return false;
    } catch (err) {
      json(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      return true;
    }
  }
}
