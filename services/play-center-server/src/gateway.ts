/**
 * Play Center WebSocket 网关：
 *  - 对局接入鉴权（sessionToken 由 Game Center 签发）
 *  - 连接 ↔ 座位绑定；忽略消息体自报的 seatNo / senderId
 *  - 心跳、断线标记、重连追帧
 *
 * 使用原生 `http` + `ws`，不依赖 Fastify，便于单进程部署与测试。
 */
import type { Server as HttpServer, IncomingMessage } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { JsonCodec, ProtocolError, type Envelope, type MsgType } from "@guandan/protocol";
import { MsgType as MT } from "@guandan/protocol";
import type { RoomRunner } from "./room-runner.js";

export interface SessionTicket {
  matchId: string;
  seatNo: number;
  userId: string;
  /** 票据所属纪元；旧纪元票据被围栏拒绝 */
  epoch: number;
}

/** 票据校验器（由 Game Center 提供） */
export type TicketResolver = (token: string) => SessionTicket | null;

/** 对局实例解析器：matchId -> RoomRunner */
export type MatchResolver = (matchId: string) => RoomRunner | null;

export interface PlayCenterGatewayOptions {
  ticketResolver: TicketResolver;
  matchResolver: MatchResolver;
  path?: string;
  heartbeatTimeoutMs?: number;
  /** 传输层编码（默认 JSON） */
  codec?: JsonCodec;
}

interface BoundClient {
  ws: WebSocket;
  ticket: SessionTicket;
  room: RoomRunner;
  lastPong: number;
}

export class PlayCenterGateway {
  private readonly wss: WebSocketServer;
  private readonly codec: JsonCodec;
  private readonly clients = new Map<WebSocket, BoundClient>();
  private readonly heartbeatMs: number;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  public onClientCountChange: ((count: number) => void) | null = null;

  public constructor(
    private readonly httpServer: HttpServer,
    private readonly opts: PlayCenterGatewayOptions,
  ) {
    this.codec = opts.codec ?? new JsonCodec();
    this.heartbeatMs = opts.heartbeatTimeoutMs ?? 30_000;
    // noServer 模式：允许与其它 WebSocketServer 共享同一 httpServer（由 attachUpgrade 分发路径）
    const path = opts.path ?? "/ws/play";
    this.wss = new WebSocketServer({ noServer: true });
    this.wss.on("connection", (ws, req) => this.onConnection(ws, req));
    httpServer.on("upgrade", (req, socket, head) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname !== path) return; // 交给其它 WebSocketServer
      this.wss.handleUpgrade(req, socket, head, (ws) => this.wss.emit("connection", ws, req));
    });
    this.heartbeatTimer = setInterval(() => this.checkHeartbeats(), Math.floor(this.heartbeatMs / 2));
    this.heartbeatTimer.unref?.();
  }

  private onConnection(ws: WebSocket, _req: IncomingMessage): void {
    let bound: BoundClient | null = null;
    let authed = false;

    const send = (msgType: MsgType, payload: unknown, extra: Partial<Envelope> = {}): void => {
      if (ws.readyState !== ws.OPEN) return;
      ws.send(this.codec.encode({ msgId: "", msgType, timestampMs: Date.now(), payload, ...extra }));
    };

    ws.on("message", (raw) => {
      let env: Envelope;
      try {
        env = this.codec.decode(raw as unknown as string);
      } catch (err) {
        send(MT.SYS_ERROR_NOTIFY, { code: "PROTOCOL_ERROR", reason: err instanceof Error ? err.message : String(err) });
        return;
      }
      try {
        if (!authed) {
          if (env.msgType !== MT.PC_JOIN_SESSION_REQ) {
            send(MT.SYS_ERROR_NOTIFY, { code: "NOT_AUTHED", reason: "请先加入对局" }, { replyTo: env.msgId });
            return;
          }
          const p = env.payload as { sessionToken: string; lastEpoch?: number; lastSeqNo?: number };
          const ticket = this.opts.ticketResolver(p.sessionToken);
          if (!ticket) {
            send(MT.SYS_ERROR_NOTIFY, { code: "INVALID_TOKEN", reason: "会话票据无效或已过期" }, { replyTo: env.msgId });
            ws.close(4001, "invalid token");
            return;
          }
          const room = this.opts.matchResolver(ticket.matchId);
          if (!room) {
            send(MT.SYS_ERROR_NOTIFY, { code: "MATCH_NOT_FOUND", reason: "对局不存在" }, { replyTo: env.msgId });
            ws.close(4004, "match not found");
            return;
          }
          bound = { ws, ticket, room, lastPong: Date.now() };
          this.clients.set(ws, bound);
          this.onClientCountChange?.(this.clients.size);
          authed = true;
          // 纪元围栏：旧纪元票据拒绝
          if (ticket.epoch < room.engine.getContext().epoch) {
            send(MT.SYS_ERROR_NOTIFY, { code: "STALE_EPOCH", reason: "对局纪元已更新，请重新获取票据" }, { replyTo: env.msgId });
            ws.close(4003, "stale epoch");
            return;
          }
          const { snapshot, replayed } = room.joinSession(ticket.seatNo, p.lastEpoch, p.lastSeqNo);
          send(MT.PC_JOIN_SESSION_REQ, { ok: true, seatNo: ticket.seatNo, epoch: snapshot.epoch }, { replyTo: env.msgId, epoch: snapshot.epoch, roomId: room.engine.getContext().roomId, matchId: ticket.matchId });
          if (replayed.length > 0) {
            send(MT.PC_EVENT_BATCH, { fromSeq: replayed[0]!.seqNo, toSeq: replayed[replayed.length - 1]!.seqNo, events: replayed }, { epoch: snapshot.epoch, seqNo: replayed[replayed.length - 1]!.seqNo });
          }
          send(MT.PC_GAME_SNAPSHOT, snapshot, { epoch: snapshot.epoch, seqNo: snapshot.lastSeqNo });
          return;
        }

        const b = bound!;
        // 心跳
        if (env.msgType === MT.SYS_HEARTBEAT_PING) {
          b.lastPong = Date.now();
          send(MT.SYS_HEARTBEAT_PONG, { t: Date.now() }, { replyTo: env.msgId });
          return;
        }
        b.lastPong = Date.now();
        // 所有对局操作都交给 RoomRunner；座位号来自票据，忽略消息体自报
        b.room.handleRequest(b.ticket.seatNo, env.msgType, env.payload, env.msgId);
      } catch (err) {
        send(MT.SYS_ERROR_NOTIFY, { code: "INTERNAL_ERROR", reason: err instanceof Error ? err.message : String(err) });
      }
    });

    const cleanup = (): void => {
      if (bound) {
        this.clients.delete(ws);
        bound.room.markOffline(bound.ticket.seatNo);
        this.onClientCountChange?.(this.clients.size);
      }
    };
    ws.on("close", cleanup);
    ws.on("error", cleanup);
  }

  private checkHeartbeats(): void {
    const now = Date.now();
    for (const [ws, b] of this.clients) {
      if (now - b.lastPong > this.heartbeatMs * 2) {
        try {
          ws.close(4000, "heartbeat timeout");
        } catch {
          /* ignore */
        }
      }
    }
  }

  /** 向指定对局的某个座位发送消息（由 Game Center/RoomTransport 调用） */
  public sendToMatch(matchId: string, seatNo: number, msgType: MsgType, payload: unknown, extra: Partial<Envelope> = {}): boolean {
    for (const b of this.clients.values()) {
      if (b.ticket.matchId === matchId && b.ticket.seatNo === seatNo && b.ws.readyState === b.ws.OPEN) {
        b.ws.send(this.codec.encode({ msgId: "", msgType, timestampMs: Date.now(), payload, epoch: b.room.engine.getContext().epoch, matchId, ...extra }));
        return true;
      }
    }
    return false;
  }

  public get clientCount(): number {
    return this.clients.size;
  }

  public close(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    for (const ws of this.clients.keys()) {
      try {
        ws.close(1001, "server shutdown");
      } catch {
        /* ignore */
      }
    }
    this.clients.clear();
    this.wss.close();
  }
}

export { ProtocolError };
