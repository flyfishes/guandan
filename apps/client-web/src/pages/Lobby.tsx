/**
 * 大厅：登录、好友房（加电脑/局规）、排位匹配、战绩。
 */
import { useEffect, useRef, useState } from "react";
import type { PlayerStatsDto, RoomStateDto } from "@guandan/protocol";
import type { GameClient } from "../network/game-client.js";

export type LobbyView = "home" | "room" | "stats";

export function Lobby({
  client,
  connected,
  onEnterTable,
  onError,
  onShowReplays,
  onOpenAccount,
}: {
  client: GameClient;
  connected: boolean;
  /** 开局请求已被服务端接受（正在进入牌桌） */
  onEnterTable: () => void;
  onError: (msg: string) => void;
  onShowReplays: () => void;
  /** 打开账户面板（未登录=登录模式；已登录=个人中心） */
  onOpenAccount: (mode: "login" | "profile") => void;
}) {
  const [entering, setEntering] = useState(false);
  const [nickname, setNickname] = useState(() => localStorage.getItem("gd_nick") ?? "");
  const [room, setRoom] = useState<RoomStateDto | null>(null);
  const [joinCode, setJoinCode] = useState("");
  const [stats, setStats] = useState<PlayerStatsDto | null>(null);
  const [busy, setBusy] = useState(false);
  const [rulePassA, setRulePassA] = useState(true);
  const [ruleTurn, setRuleTurn] = useState(30);
  const [ruleTribute, setRuleTribute] = useState(15);
  // 卸载时清理所有过渡态定时器
  const enteringTimers = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  useEffect(() => {
    const timers = enteringTimers.current;
    return () => {
      for (const t of timers) clearTimeout(t);
      timers.clear();
    };
  }, []);


  useEffect(() => {
    return client.onRoomState((r) => {
      const dto = r as RoomStateDto;
      if (dto && dto.roomId) setRoom(dto);
      else if ((r as { left?: boolean }).left) setRoom(null);
    });
  }, [client]);

  useEffect(() => {
    if (!connected) return;
    client.queryStats().then((e) => setStats(((e.payload as { stats: PlayerStatsDto | null }).stats) ?? null)).catch(() => {});
  }, [client, connected]);

  const run = async (fn: () => Promise<void>): Promise<void> => {
    setBusy(true);
    try {
      await fn();
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const ensureNick = (): string => {
    const n = nickname.trim() || "游客";
    localStorage.setItem("gd_nick", n);
    client.nickname = n;
    return n;
  };

  /** 昵称输入完成（失焦/回车）后同步到服务端，使账号、房间与牌桌上的昵称一起更新 */
  const commitNickname = (): void => {
    const n = nickname.trim();
    if (!n || n === client.nickname) return;
    void run(async () => {
      const confirmed = await client.updateNickname(n);
      setNickname(confirmed);
      localStorage.setItem("gd_nick", confirmed);
    });
  };

  const createRoom = (kind: "FRIEND" | "RANKED"): void =>
    void run(async () => {
      ensureNick();
      const e = await client.createRoom(kind, kind === "FRIEND" ? { passAFailLimit: rulePassA ? 3 : null, turnTimeoutMs: ruleTurn * 1000, tributeTimeoutMs: ruleTribute * 1000 } : undefined);
      if (e.msgType === "GC_ROOM_STATE_SYNC") setRoom(e.payload as RoomStateDto);
      else onError((e.payload as { reason?: string }).reason ?? "创建失败");
    });

  const join = (): void =>
    void run(async () => {
      ensureNick();
      const e = await client.joinRoom(joinCode.trim());
      if (e.msgType === "GC_ROOM_STATE_SYNC") setRoom(e.payload as RoomStateDto);
      else onError((e.payload as { reason?: string }).reason ?? "加入失败");
    });

  const start = (): void =>
    void run(async () => {
      const e = await client.startRoom();
      if (e.msgType === "SYS_ERROR_NOTIFY") {
        onError((e.payload as { reason?: string }).reason ?? "无法开局");
        return;
      }
      // 开局已被接受：进入“正在进入牌桌”过渡态；牌桌由随后的 Play Center 快照驱动。
      // 若长时间未拿到快照（对局服务不可达等），给出明确提示而不是无响应。
      setEntering(true);
      onEnterTable();
      // 过渡态超时提示：进入牌桌后本组件卸载，定时器随之清除，不会误报
      const timer = setTimeout(() => {
        setEntering(false);
        onError("进入牌桌超时，请检查网络后重试，或刷新页面恢复对局");
      }, 10_000);
      enteringTimers.current.add(timer);
    });
  const match = (mode: "CASUAL" | "RANKED"): void =>
    void run(async () => {
      ensureNick();
      const e = await client.enqueueMatch(mode);
      if (e.msgType === "SYS_ERROR_NOTIFY") {
        const p = e.payload as { code: string; reason?: string };
        if (p.code !== "QUEUED") onError(p.reason ?? "匹配失败");
        else onError(mode === "CASUAL" ? "已加入休闲匹配，15 秒内未凑齐 4 人将由电脑补位…" : "已加入排位匹配，等待 4 人成局…");
      }
    });

  if (room) {
    const isOwner = room.ownerUserId === client.userId;
    const humans = room.seats.filter((s) => s.userId && !s.isBot).length;
    return (
      <div className="lobby">
        <div className="card-panel">
          <h2 style={{ margin: 0, color: "var(--gold)" }}>
            {room.roomKind === "RANKED" ? "排位房" : "好友房"} · 房间号 <b data-testid="room-code">{room.roomCode}</b>
          </h2>
          <div className="sub">
            分享房间号给好友；一阶段所有对局均使用云端服务器（Server Host）。
            <br />
            <span data-testid="auto-start-hint" style={{ color: "var(--gold)" }}>
              坐位凑满 4 人（含电脑）且所有真人已准备后自动开局，房主无需准备。
            </span>
          </div>
          <div className="seats">
            {room.seats.map((s) => (
              <div key={s.seatNo} className={`seat-box ${s.isBot ? "bot" : s.userId ? "" : "empty"}`}>
                <div>座位 {s.seatNo + 1}</div>
                <b>{s.nickname ?? "空位"}</b>
                {s.isBot && <span className="pill">🤖 {s.botDifficulty === "EASY" ? "初级" : s.botDifficulty === "MASTER" ? "大师" : "进阶"}</span>}
                {!s.isBot && s.userId && (
                  <span className="pill">
                    {s.userId === room.ownerUserId ? "房主" : s.isReady ? "已准备" : "未准备"}
                  </span>
                )}
                {room.roomKind === "FRIEND" && isOwner && !s.userId && (
                  <select
                    defaultValue=""
                    aria-label={`为座位 ${s.seatNo + 1} 添加电脑`}
                    onChange={(e) => {
                      const v = e.target.value as "EASY" | "MEDIUM" | "MASTER" | "";
                      if (!v) return;
                      e.target.value = "";
                      void run(async () => {
                        const resp = await client.addBot(s.seatNo, v);
                        if (resp.msgType === "GC_ROOM_STATE_SYNC") setRoom(resp.payload as RoomStateDto);
                        else onError((resp.payload as { reason?: string }).reason ?? "添加电脑失败");
                      });
                    }}
                  >
                    <option value="">+ 添加电脑</option>
                    <option value="EASY">初级 AI</option>
                    <option value="MEDIUM">进阶 AI</option>
                    <option value="MASTER">大师 AI</option>
                  </select>
                )}
                {room.roomKind === "FRIEND" && isOwner && s.isBot && (
                  <button
                    className="ghost"
                    onClick={() =>
                      void run(async () => {
                        const resp = await client.removeBot(s.seatNo);
                        if (resp.msgType === "GC_ROOM_STATE_SYNC") setRoom(resp.payload as RoomStateDto);
                      })
                    }
                  >
                    移除
                  </button>
                )}
              </div>
            ))}
          </div>
          <div className="row" style={{ color: "var(--muted)", fontSize: 13 }}>
            局规：过 A 三次未过{room.ruleConfig.passAFailLimit ? `降回 ${2} 级` : "不降级"} · 出牌 {room.ruleConfig.turnTimeoutMs / 1000}s · 进还贡 {room.ruleConfig.tributeTimeoutMs / 1000}s
          </div>
          <div className="row">
            {!isOwner && (
              <button
                className="ghost"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const resp = await client.setReady(true);
                    if (resp.msgType === "GC_ROOM_STATE_SYNC") setRoom(resp.payload as RoomStateDto);
                    else onError((resp.payload as { reason?: string }).reason ?? "准备失败");
                  })
                }
              >
                准备
              </button>
            )}
            <button className="primary" disabled={busy || entering || humans === 0} onClick={start} title="通常无需点击：人满且全员准备后自动开局">
              {entering ? "正在进入牌桌…" : "开始对局"}
            </button>
            <button
              className="ghost"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await client.leaveRoom();
                  setRoom(null);
                })
              }
            >
              离开房间
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="lobby">
      <h1>掼 蛋</h1>
      <div className="sub">
        {connected ? (
          <>
            已登录：<b data-testid="nickname">{client.nickname || "游客"}</b> · 云端竞技服{" "}
            <button className="ghost" data-testid="open-account" onClick={() => onOpenAccount("profile")}>
              个人中心
            </button>
            <button className="ghost" data-testid="account-login-entry" onClick={() => onOpenAccount("login")}>
              账号密码登录
            </button>
          </>
        ) : (
          "连接中…"
        )}
      </div>
      <div className="card-panel">
        <div className="row">
          <label>
            昵称
            <input
              type="text"
              value={nickname}
              onChange={(e) => setNickname(e.target.value)}
              onBlur={commitNickname}
              onKeyDown={(e) => {
                if (e.key === "Enter") (e.target as HTMLInputElement).blur();
              }}
              maxLength={12}
              placeholder="输入昵称后回车"
              aria-label="昵称"
            />
          </label>
        </div>
        <div className="row">
          <label>
            <input type="checkbox" checked={rulePassA} onChange={(e) => setRulePassA(e.target.checked)} /> 过 A 三次未过降回 2
          </label>
          <label>
            出牌时限
            <input type="number" min={10} max={60} step={5} value={ruleTurn} onChange={(e) => setRuleTurn(Number(e.target.value))} /> 秒
          </label>
          <label>
            进还贡时限
            <input type="number" min={10} max={30} step={5} value={ruleTribute} onChange={(e) => setRuleTribute(Number(e.target.value))} /> 秒
          </label>
        </div>
        <div className="row">
          <button className="primary" disabled={busy || !connected} onClick={() => createRoom("FRIEND")}>
            创建好友房
          </button>
          <input type="text" value={joinCode} onChange={(e) => setJoinCode(e.target.value.replace(/\D/g, "").slice(0, 6))} placeholder="6 位房间号" aria-label="房间号" />
          <button disabled={busy || !connected || joinCode.length !== 6} onClick={join}>
            加入房间
          </button>
        </div>
        <div className="row">
          <button className="ghost" data-testid="show-replays" disabled={!connected} onClick={onShowReplays}>
            对局记录
          </button>
          <button className="ghost" disabled={busy || !connected} onClick={() => match("CASUAL")}>
            休闲匹配（15 秒超时电脑补位）
          </button>
          <button className="ghost" disabled={busy || !connected} onClick={() => match("RANKED")}>
            排位匹配
          </button>
        </div>
        {stats && (
          <div className="stats" data-testid="stats">
            <div>
              <b>{stats.rankedMatches}</b>排位场次
            </div>
            <div>
              <b>{stats.rankedMatches ? Math.round((stats.rankedWins / stats.rankedMatches) * 100) : 0}%</b>胜率
            </div>
            <div>
              <b>{stats.doubleDownRounds}</b>双下局
            </div>
            <div>
              <b>{stats.passACount}</b>过 A 次数
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
