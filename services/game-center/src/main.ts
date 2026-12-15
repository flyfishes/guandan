/**
 * 组合根：同一进程内运行 Game Center（/ws + HTTP API + 静态资源）与 Play Center 网关（/ws/play）。
 * 一阶段部署形态（DECISIONS.md A3）：模块内直连，存储层可插拔。
 *
 * 环境变量：
 *   PORT               HTTP 监听端口（默认 3000）
 *   HOST               监听地址（默认 0.0.0.0）
 *   PLAY_ENDPOINT      对外可达的 Play Center 接入地址（默认 ws://localhost:PORT/ws/play）
 *   PUBLIC_PROTO       ws | wss（默认 ws）
 *   PUBLIC_HOST        对外可达的主机:端口（默认 localhost:PORT）
 *   BOT_DELAY_MIN/MAX  Bot 拟人化延迟毫秒（默认 800/2200）
 *   STATIC_DIR         Web 静态资源目录（可选）
 */
import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, normalize } from "node:path";
import { PlayCenterGateway, RoomRunner, type MatchEndedSummary } from "@guandan/play-center-server";
import { SessionManager } from "./session-manager.js";
import { GameCenterGateway } from "./gateway.js";
import { GameCenterService } from "./game-center-service.js";

export interface CreateServerOptions {
  port?: number;
  host?: string;
  playEndpoint?: string;
  botDelayMs?: [number, number];
  staticDir?: string;
  /** 允许在测试中提前停止对局回收计时 */
  matchRetainMs?: number;
}

export interface RunningServer {
  httpServer: Server;
  service: GameCenterService;
  runners: Map<string, RoomRunner>;
  port: number;
  close: () => Promise<void>;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".map": "application/json",
};

export function createApp(options: CreateServerOptions = {}): RunningServer {
  const port = options.port ?? Number(process.env.PORT ?? 3000);
  const host = options.host ?? process.env.HOST ?? "0.0.0.0";
  const proto = process.env.PUBLIC_PROTO ?? "ws";
  const publicHost = process.env.PUBLIC_HOST ?? `localhost:${port}`;
  const playEndpoint = options.playEndpoint ?? process.env.PLAY_ENDPOINT ?? `${proto}://${publicHost}/ws/play`;
  const botDelay = options.botDelayMs ?? [Number(process.env.BOT_DELAY_MIN ?? 800), Number(process.env.BOT_DELAY_MAX ?? 2200)];
  const staticDir = options.staticDir ?? process.env.STATIC_DIR ?? "";
  const matchRetainMs = options.matchRetainMs ?? 60_000;

  const staticRoot = staticDir ? normalize(staticDir) : "";
  const serveStatic = (req: IncomingMessage, res: ServerResponse): boolean => {
    if (!staticRoot) return false;
    const url = new URL(req.url ?? "/", "http://localhost");
    let rel = decodeURIComponent(url.pathname);
    if (rel === "/") rel = "/index.html";
    let file = normalize(join(staticRoot, rel));
    if (!file.startsWith(staticRoot) || !existsSync(file)) file = join(staticRoot, "index.html");
    if (!existsSync(file)) return false;
    res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" });
    res.end(readFileSync(file));
    return true;
  };

  const httpServer = createServer();

  // ---- Play Center ----
  const runners = new Map<string, RoomRunner>();
  const sessions = new SessionManager();
  const playGateway = new PlayCenterGateway(httpServer, {
    ticketResolver: (token) => sessions.resolve(token),
    matchResolver: (matchId) => runners.get(matchId) ?? null,
  });

  // ---- Game Center ----
  const service = new GameCenterService({
    playEndpoint,
    sessionManager: sessions,
    launchMatch: (params) => {
      const matchId = params.matchId;
      const runner = new RoomRunner(
        {
          sendToSeat: (seatNo, msgType, payload, seqNo) => {
            playGateway.sendToMatch(matchId, seatNo, msgType, payload, seqNo !== undefined ? { seqNo } : {});
          },
        },
        {
          matchId,
          roomId: params.roomId,
          roomKind: params.roomKind,
          seats: params.seats.map((s) => ({ userId: s.userId, nickname: s.nickname, isBot: s.isBot, difficulty: s.botDifficulty, rankTier: s.rankTier })),
          ruleConfig: params.ruleConfig,
          epoch: 1,
          botDelayMs: botDelay,
          onMatchEnded: (summary: MatchEndedSummary) => {
            void service.onMatchEnded(summary);
            const t = setTimeout(() => runners.delete(matchId), matchRetainMs);
            t.unref?.();
          },
        },
      );
      runners.set(matchId, runner);
      runner.start(params.firstLeaderSeat);
      return { matchId, roomId: params.roomId, seatUserIds: params.seats.map((s) => s.userId) };
    },
  });
  service.onSeatOffline = (matchId, seatNo) => runners.get(matchId)?.markOffline(seatNo);
  // 改名同步到进行中的对局（牌桌上的昵称来自对局引擎的座位信息）
  service.onNicknameChanged = (matchId, seatNo, nickname) => runners.get(matchId)?.setNickname(seatNo, nickname);
  const gcGateway = new GameCenterGateway({ service, port, host, sharedServer: true }, httpServer);
  const apiHandler = gcGateway.mountHttp();
  httpServer.on("request", (req, res) => {
    // 单一入口：先 API（/healthz、/api/*），再静态资源（SPA 回退），最后 404
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (path.startsWith("/api/") || path === "/healthz") {
      void apiHandler(req, res);
      return;
    }
    if (serveStatic(req, res)) return;
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  });

  return {
    httpServer,
    service,
    runners,
    port,
    close: () =>
      new Promise((resolve) => {
        for (const r of runners.values()) r.destroy();
        playGateway.close();
        gcGateway.close();
        httpServer.close(() => resolve());
        setTimeout(resolve, 1000).unref?.();
      }),
  };
}

function main(): void {
  const app = createApp();
  const host = process.env.HOST ?? "0.0.0.0";
  app.httpServer.listen(app.port, host, () => {
    const addr = app.httpServer.address() as AddressInfo;
    console.log(`[guandan] Game Center  http://${addr.address}:${addr.port}  (ws: /ws)`);
    console.log(`[guandan] Play Center  ws: /ws/play`);
  });
  const shutdown = (): void => {
    console.log("[guandan] shutting down...");
    void app.close().then(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref?.();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

const isDirectRun = (() => {
  const argv1 = process.argv[1];
  return typeof argv1 === "string" && /main\.js$|main\.ts$/.test(argv1);
})();
if (isDirectRun) main();
