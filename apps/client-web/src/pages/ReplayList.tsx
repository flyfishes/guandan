/**
 * 对局记录：列出我最近的对局，可展开查看每局出牌明细日志（含牌面与牌型）。
 * 数据来自 Game Center 的对局录像存证（DECISIONS.md I54）。
 */
import { useEffect, useState } from "react";
import type { ReplayActionDto, ReplayRecordDto, ReplayRoundDto } from "@guandan/protocol";
import type { GameClient } from "../network/game-client.js";
import { PATTERN_LABEL, cardLabel, isRed, rankLabel, suitSymbol } from "../table/hand-utils.js";

const ACTION_LABEL: Record<ReplayActionDto["type"], string> = {
  TRIBUTE: "进贡",
  RETURN_TRIBUTE: "还贡",
  PLAY: "出牌",
  PASS: "不出",
};

function MiniCard({ card }: { card: NonNullable<ReplayActionDto["cards"]>[number] }) {
  const red = card.isWild || card.suit === 0 || card.suit === 2;
  return (
    <span
      className={`mini-card ${red ? "red" : ""} ${card.isWild ? "wild" : ""}`}
      title={card.isWild ? `${cardLabel(card)}（逢人配）` : cardLabel(card)}
    >
      {card.rank >= 15 ? (card.rank === 16 ? "大王" : "小王") : `${suitSymbol(card.suit)}${rankLabel(card.rank)}`}
    </span>
  );
}

function RoundDetail({ round, actions, nameOf }: { round: ReplayRoundDto; actions: ReplayActionDto[]; nameOf: (seat: number) => string }) {
  const [open, setOpen] = useState(false);
  const acts = actions.filter((a) => a.roundNo === round.roundNo);
  return (
    <div className="replay-round" data-testid={`replay-round-${round.roundNo}`}>
      <button className="ghost replay-round-head" onClick={() => setOpen((x) => !x)}>
        <b>第 {round.roundNo} 局</b> · 打 {round.levelRank >= 14 ? "A" : round.levelRank} ·{" "}
        {round.resultType === "DOUBLE_DOWN" ? "双下 +3" : round.resultType === "SINGLE_DOWN" ? "单下 +2" : "+1"} ·
        头游 {nameOf(round.finishedOrder[0] ?? 0)} {round.passedA ? "· 过 A ✓" : ""}
        <span style={{ color: "var(--muted)" }}>{open ? " ▲" : " ▼"}</span>
      </button>
      {open && (
        <ol className="replay-actions">
          {acts.map((a) => (
            <li key={a.seq}>
              <b>{nameOf(a.seatNo)}</b>
              <span>{ACTION_LABEL[a.type]}</span>
              {a.type === "PASS" ? null : <span>：</span>}
              {a.cards ? a.cards.map((c, i) => <MiniCard key={`${a.seq}-${i}`} card={c} />) : null}
              {a.patternType && <span className="pill"> {PATTERN_LABEL[a.patternType] ?? a.patternType}</span>}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

export function ReplayList({ client, onBack }: { client: GameClient; onBack: () => void }) {
  const [list, setList] = useState<ReplayRecordDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    client
      .listMyReplays()
      .then((e) => {
        if (!alive) return;
        const p = e.payload as { ok: boolean; replays?: ReplayRecordDto[] };
        setList(p.replays ?? []);
      })
      .catch((err) => alive && setError(err instanceof Error ? err.message : String(err)));
    return () => {
      alive = false;
    };
  }, [client]);

  if (error) return <div className="lobby"><div className="card-panel">加载失败：{error}<button className="ghost" onClick={onBack}>返回</button></div></div>;
  if (!list) return <div className="lobby"><div className="sub">加载对局记录…</div></div>;
  if (list.length === 0)
    return (
      <div className="lobby">
        <div className="card-panel">
          <h2 style={{ margin: 0, color: "var(--gold)" }}>对局记录</h2>
          <div className="sub">暂无已结束的对局。完成一局后即可在这里查看出牌明细。</div>
          <button className="ghost" onClick={onBack}>返回大厅</button>
        </div>
      </div>
    );

  return (
    <div className="lobby" style={{ justifyContent: "flex-start" }}>
      <div className="card-panel" style={{ width: "min(860px, 96vw)" }}>
        <div className="row" style={{ justifyContent: "space-between" }}>
          <h2 style={{ margin: 0, color: "var(--gold)" }}>对局记录（{list.length}）</h2>
          <button className="ghost" onClick={onBack}>返回大厅</button>
        </div>
        {list.map((r) => {
          const nameOf = (seat: number): string => r.players.find((p) => p.seatNo === seat)?.nickname ?? `座位${seat + 1}`;
          const iWon = r.players.some((p) => p.team === r.winnerTeam && p.userId === client.userId);
          const isOpen = expanded === r.replayCode;
          return (
            <div key={r.replayCode} className="replay-item">
              <button className="ghost replay-item-head" onClick={() => setExpanded(isOpen ? null : r.replayCode)}>
                <b style={{ color: iWon ? "var(--gold)" : "var(--red)" }}>{iWon ? "胜" : "负"}</b>
                <span>{new Date(r.finishedAt).toLocaleString()}</span>
                <span>共 {r.rounds.length} 局 · 打到 {r.teamLevels[r.winnerTeam]! >= 14 ? "A" : r.teamLevels[r.winnerTeam]} 级 · {r.roomKind === "RANKED" ? "排位" : "好友房"}</span>
                <span className="pill">回放码 {r.replayCode}</span>
                <span style={{ color: "var(--muted)" }}>{isOpen ? "▲" : "▼"}</span>
              </button>
              {isOpen && (
                <div className="replay-detail">
                  <div className="row" style={{ color: "var(--muted)", fontSize: 13 }}>
                    {r.players.map((p) => (
                      <span key={p.seatNo} className="pill">
                        {p.seatNo + 1}号 {p.nickname} {p.team === r.winnerTeam ? "（胜方）" : ""} {p.isBot ? "🤖" : ""}
                      </span>
                    ))}
                  </div>
                  {r.rounds.map((round) => (
                    <RoundDetail key={round.roundNo} round={round} actions={r.actions} nameOf={nameOf} />
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
