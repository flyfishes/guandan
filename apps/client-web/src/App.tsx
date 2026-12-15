/**
 * 应用根组件：维护 GameClient 单例，在大厅与牌桌之间切换。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import type { ErrorNotify, ViewSnapshot } from "@guandan/protocol";
import { GameClient } from "./network/game-client.js";
import { Lobby } from "./pages/Lobby.js";
import { ReplayList } from "./pages/ReplayList.js";
import { Avatar } from "./table/Avatar.js";
import { AccountPanel } from "./pages/AccountPanel.js";
import { Table } from "./table/Table.js";
import type { TableView } from "./table/view-reducer.js";

function resolveWs(path: string): string {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  return `${proto}://${location.host}${path}`;
}

export default function App() {
  const client = useMemo(
    () =>
      new GameClient({
        gcUrl: resolveWs("/ws"),
        playUrl: resolveWs("/ws/play"),
        getToken: () => localStorage.getItem("gd_token"),
        setToken: (t) => localStorage.setItem("gd_token", t),
      }),
    [],
  );
  const [connected, setConnected] = useState(false);
  const [view, setView] = useState<TableView | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [hintIds, setHintIds] = useState<number[] | undefined>(undefined);
  const [showReplays, setShowReplays] = useState(false);
  const [accountView, setAccountView] = useState<"none" | "login" | "profile">("none");

  useEffect(() => {
    let mounted = true;
    // 首次登录即带上本地保存的昵称，避免先以“游客N”创建账号再改名
    client.nickname = localStorage.getItem("gd_nick") ?? "";
    client
      .connect()
      .then(() => mounted && setConnected(true))
      .catch((err) => mounted && setToast(err instanceof Error ? err.message : String(err)));
    const unsub = client.subscribe((v, info) => {
      if (!mounted) return;
      setView(v);
      if (info?.error) {
        setToast(info.error.reason);
        setTimeout(() => client.clearError(), 2500);
      }
    });
    // 提示：直接替玩家选中推荐牌组（再次点击“提示” cycling 到下一组），并短暂高亮
    // 提示的“选中候选牌”由 GameClient 完成；此处只做短暂高亮
    client.onHint = (candidates) => {
      if (!mounted) return;
      setHintIds(candidates[0] ?? []);
      setTimeout(() => setHintIds(undefined), 1500);
    };
    return () => {
      mounted = false;
      unsub();
      client.dispose();
    };
  }, [client]);

  /** 返回大厅（游戏进行中=退出本场比赛）：断开与 GameCenter/PlayCenter 的连接。
   * 服务端将对局中的座位交给电脑托管，其余玩家不受影响。 */
  const exitMatch = useCallback(() => {
    setView(null);
    setHintIds(undefined);
    client.exitMatch();
  }, [client]);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((t) => (t === msg ? null : t)), 3000);
  }, []);

  const inTable = !!view && view.snapshot.matchInfo.matchState !== "MATCH_ENDED";
  const ended = !!view && view.snapshot.matchInfo.matchState === "MATCH_ENDED";

  const actions = useMemo(
    () => ({
      playCards: (ids: number[]) => client.playCards(ids),
      pass: () => client.pass(),
      submitTribute: (id: number) => client.submitTribute(id),
      submitReturn: (id: number) => client.submitReturn(id),
      toggleHostage: (en: boolean) => client.toggleHostage(en),
      startNextRound: () => client.startNextRound(),
      requestHint: () => client.requestHint(),
      setSelection: (ids: number[]) => client.setSelection(ids),
    }),
    [client],
  );

  return (
    <div className="app">
      <TopBar view={view?.snapshot ?? null} connected={connected} onHome={() => setView(null)} />
      {view ? (
        <Table view={view} actions={actions} hintIds={hintIds} />
      ) : showReplays ? (
        <ReplayList client={client} onBack={() => setShowReplays(false)} />
      ) : accountView !== "none" ? (
        <AccountPanel client={client} mode={accountView} onBack={() => setAccountView("none")} onError={showToast} />
      ) : (
        <Lobby client={client} connected={connected} onEnterTable={() => {}} onError={showToast} onShowReplays={() => setShowReplays(true)} onOpenAccount={(mode) => setAccountView(mode)} />
      )}
      {toast && (
        <div className="toast" role="alert">
          {toast}
        </div>
      )}
      {ended && view && (
        <div className="overlay">
          <div className="panel">
            <h2>对局结束</h2>
            <div>
              {view.snapshot.matchInfo.matchWinnerTeam === view.snapshot.players[view.snapshot.viewerSeat]!.team ? "🎉 我方获胜" : "对方获胜"}
              ，成功过 A！
            </div>
            <button className="primary" onClick={() => setView(null)}>
              返回大厅
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function TopBar({ view, connected, onHome }: { view: ViewSnapshot | null; connected: boolean; onHome: () => void }) {
  return (
    <div className={`topbar ${view ? "in-game" : ""}`}>
      {view ? (
        <>
          <span className={`score us ${view.matchInfo.attackTeam === view.players[view.viewerSeat]!.team ? "attack" : ""}`}>
            我方 <span className="level">{view.matchInfo.teamLevels[view.players[view.viewerSeat]!.team]! >= 14 ? "A" : view.matchInfo.teamLevels[view.players[view.viewerSeat]!.team]}</span>
          </span>
          <span className={`score them ${view.matchInfo.attackTeam !== view.players[view.viewerSeat]!.team ? "attack" : ""}`}>
            敌方 <span className="level">{view.matchInfo.teamLevels[1 - view.players[view.viewerSeat]!.team]! >= 14 ? "A" : view.matchInfo.teamLevels[1 - view.players[view.viewerSeat]!.team]}</span>
          </span>
          <span>
            主打 <b className="level">{view.matchInfo.levelRank >= 14 ? "A" : view.matchInfo.levelRank}</b> <span style={{ color: "#ff7a90" }}>♥</span> 逢人配
          </span>
          <span className="spacer" />
          <span className="net" title="Server Host 模式：所有操作由云端校验">
            ☁️ 云端竞技 · 第 {view.matchInfo.roundNo} 局
          </span>
          <button className="ghost" onClick={onHome}>
            返回大厅
          </button>
          {/* 本机玩家：头像 + 昵称（状态栏最右侧，DECISIONS I72） */}
          <span className="topbar-me" data-testid="topbar-me">
            <Avatar seed={view.players[view.viewerSeat]?.avatarSeed} size={22} />
            <b>{view.players[view.viewerSeat]?.nickname}</b>
          </span>
        </>
      ) : (
        <>
          <b style={{ color: "var(--gold)" }}>掼蛋</b>
          <span className="spacer" />
          <span className="net">{connected ? "☁️ 已连接云端" : "⚠️ 未连接"}</span>
        </>
      )}
    </div>
  );
}

export type { ErrorNotify };
