/**
 * 牌桌：只渲染脱敏视图（TableView）并发送操作请求。不做规则裁决。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { CardDto, PlayerPublicInfo, ViewSnapshot } from "@guandan/protocol";
import { Avatar } from "./Avatar.js";
import { TIER_NAMES } from "../pages/tier-names.js";
import { canBeatPattern } from "@guandan/play-center-core";
import { PlayingCard } from "./PlayingCard.js";
import type { TableView, TrickPlay } from "./view-reducer.js";
import { flattenColumns, previewPattern, smartRangeSelect, sortHandDefault, toggleColumn, toggleSelected, toCoreCard, PATTERN_LABEL, cardLabel, type CardGroup, createGroup, dissolveGroup, dissolveAll, buildGroupedColumns, pruneGroups, groupFullySelected } from "./hand-utils.js";

export interface TableActions {
  playCards: (ids: number[]) => void;
  pass: () => void;
  submitTribute: (cardId: number) => void;
  submitReturn: (cardId: number) => void;
  toggleHostage: (enable: boolean) => void;
  startNextRound: () => void;
  requestHint: () => void;
  setSelection: (ids: number[]) => void;
}

const SEAT_NAME = ["我", "下家", "对家", "上家"];

function seatClass(seatNo: number, viewer: number): string {
  const rel = (seatNo - viewer + 4) % 4;
  return rel === 0 ? "me" : rel === 1 ? "right" : rel === 2 ? "partner" : "left";
}

export function Table({ view, actions, hintIds }: { view: TableView; actions: TableActions; hintIds?: number[] }) {
  const s = view.snapshot;
  const me = s.players[s.viewerSeat]!;
  const phase = s.roundState.roundState;
  const active = s.matchInfo.matchState === "MATCH_ACTIVE";
  const isMyTurn = active && s.table.currentTurnSeat === s.viewerSeat && !me.isHostage;
  const isTributeMe = phase === "R_TRIBUTE_WAIT" && s.roundState.tribute.eligibleTributeIds.length > 0;
  const isReturnMe = phase === "R_RETURN_TRIBUTE_WAIT" && s.roundState.tribute.eligibleReturnIds.length > 0;
  const mustFollow = s.table.lastTrickWinnerSeat !== null && s.table.lastTrickWinnerSeat !== s.viewerSeat;

  /**
   * 当前玩家可执行的动作（与 Host 状态机各阶段一一对应，见 DECISIONS.md I41）：
   *  - "play"  ：行牌阶段、轮到我，可出牌；mustFollow 时还可“不出”
   *  - "tribute"：进贡阶段、我是贡方
   *  - "return" ：还贡阶段、我是受贡方
   *  - "none"  ：非我回合 / 已托管 / 局间 / 已结束
   */
  const myAction: "play" | "tribute" | "return" | "none" = !isMyTurn ? "none" : isTributeMe ? "tribute" : isReturnMe ? "return" : phase === "R_PLAYING" ? "play" : "none";

  const selectedCards = useMemo(() => s.myHand.filter((c) => view.selectedIds.includes(c.id)), [s.myHand, view.selectedIds]);
  const preview = previewPattern(selectedCards, s.matchInfo.levelRank);

  // 能否出牌（仅做展示，最终以 Host 为准）
  const canPlay = useMemo(() => {
    if (!preview) return false;
    const prev = s.table.lastTrickWinnerSeat === null || s.table.lastTrickWinnerSeat === s.viewerSeat ? null : s.table.lastTrickPattern;
    if (!prev) return true;
    return canBeatPattern(
      { type: preview.type as never, mainWeight: preview.mainWeight, length: preview.length, cards: preview.cards.map(toCoreCard) },
      { type: prev.type as never, mainWeight: prev.mainWeight, length: prev.length, cards: prev.cards.map(toCoreCard) },
    );
  }, [preview, s.table.lastTrickWinnerSeat, s.table.lastTrickPattern, s.viewerSeat]);

  // ---------- 理牌 ----------
  const [sortMode, setSortMode] = useState<"default" | "flush" | "bomb">("default");
  // 手动组牌：人工选牌 → 组牌 → 作为整体选中；恢复 = 打散。仅本地 UI 状态，出完的牌自动清理
  const [groups, setGroups] = useState<CardGroup[]>([]);
  const nextGroupId = useRef(1);
  const baseColumns = useMemo(() => sortHandDefault(s.myHand, s.matchInfo.levelRank), [s.myHand, s.matchInfo.levelRank, sortMode]);
  const columns = useMemo(
    () => (groups.length === 0 ? baseColumns : buildGroupedColumns(s.myHand, s.matchInfo.levelRank, groups, baseColumns)),
    [baseColumns, groups, s.myHand, s.matchInfo.levelRank],
  );
  // 手牌变化（出牌/进还贡）后清理失效组合
  useEffect(() => {
    setGroups((prev) => pruneGroups(prev, s.myHand));
  }, [s.myHand]);
  // 新一局清空组合（roundNo 变化）
  const roundNo = s.matchInfo.roundNo;
  const prevRound = useRef(roundNo);
  useEffect(() => {
    if (prevRound.current !== roundNo) {
      prevRound.current = roundNo;
      setGroups([]);
      setNextGroupIdOne();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roundNo]);
  const setNextGroupIdOne = (): void => {
    nextGroupId.current = 1;
  };

  /** 组牌：把当前选中的牌收编为一个组合 */
  const makeGroup = (): void => {
    const ids = view.selectedIds;
    if (ids.length < 2) return;
    const result = createGroup(groups, ids, nextGroupId.current);
    if (!result) return;
    setGroups(result.groups);
    nextGroupId.current += 1;
    actions.setSelection(result.group.cardIds); // 组牌完成：整组选中
  };

  /** 恢复（打散）：把一个组合的牌还原为普通牌 */
  const breakGroup = (groupId: number): void => {
    setGroups(dissolveGroup(groups, groupId));
  };

  /** 点击组合列：整组选中/取消（整体出牌的入口） */
  const toggleGroupSelection = (groupId: number): void => {
    const g = groups.find((x) => x.id === groupId);
    if (!g) return;
    if (groupFullySelected(groups, groupId, view.selectedIds)) {
      actions.setSelection(view.selectedIds.filter((id) => !g.cardIds.includes(id)));
    } else {
      actions.setSelection([...new Set([...view.selectedIds, ...g.cardIds])]);
    }
  };
  // 进还贡阶段的可选/置灰
  const eligibleTribute = new Set(s.roundState.tribute.eligibleTributeIds);
  const eligibleReturn = new Set(s.roundState.tribute.eligibleReturnIds);
  const locked = (c: CardDto): boolean => {
    if (isTributeMe) return !eligibleTribute.has(c.id);
    if (isReturnMe) return !eligibleReturn.has(c.id);
    return false;
  };

  // ---------- 选牌手势 ----------
  const dragFrom = useRef<number | null>(null);
  const onColumnClick = (idx: number, col: CardDto[], cardId?: number) => {
    if (dragFrom.current !== null && dragFrom.current !== idx) {
      actions.setSelection(smartRangeSelect(view.selectedIds, columns, dragFrom.current, idx, s.matchInfo.levelRank));
      dragFrom.current = null;
      return;
    }
    if (cardId !== undefined) actions.setSelection(toggleSelected(view.selectedIds, cardId));
    else actions.setSelection(toggleColumn(view.selectedIds, col));
  };

  // ---------- 倒计时 ----------
  const [remaining, setRemaining] = useState<number>(0);
  useEffect(() => {
    const tick = (): void => {
      // 相对倒计时：基于本机收到回合事件的时刻推算，不依赖客户端与服务端时钟一致
      const d = view.turnEndsAtLocal;
      setRemaining(d === null ? 0 : Math.max(0, Math.ceil((d - Date.now()) / 1000)));
    };
    tick();
    const t = setInterval(tick, 500);
    return () => clearInterval(t);
  }, [view.turnEndsAtLocal, s.table.turnSeq]);

  /** 提交当前选择。按状态机阶段分派：进贡 / 还贡 / 出牌 */
  const submit = (): void => {
    if (view.pending) return;
    if (myAction === "tribute") {
      if (selectedCards.length === 1 && eligibleTribute.has(selectedCards[0]!.id)) actions.submitTribute(selectedCards[0]!.id);
      return;
    }
    if (myAction === "return") {
      if (selectedCards.length === 1 && eligibleReturn.has(selectedCards[0]!.id)) actions.submitReturn(selectedCards[0]!.id);
      return;
    }
    if (myAction === "play" && selectedCards.length > 0 && canPlay) actions.playCards(view.selectedIds);
  };

  // 各按钮可用性（只依赖 myAction，保证与状态机一致）
  const oneSelected = selectedCards.length === 1 ? selectedCards[0]! : null;
  const canSubmit =
    myAction === "tribute"
      ? oneSelected !== null && eligibleTribute.has(oneSelected.id)
      : myAction === "return"
        ? oneSelected !== null && eligibleReturn.has(oneSelected.id)
        : myAction === "play" && canPlay && selectedCards.length > 0;
  const canPass = myAction === "play" && mustFollow;
  const canHint = myAction === "play";
  const submitLabel = myAction === "tribute" ? "进贡" : myAction === "return" ? "还贡" : "出牌";

  const onKey = (e: KeyboardEvent): void => {
    if (e.code === "Space") {
      e.preventDefault();
      submit();
    } else if (e.code === "Escape") {
      actions.setSelection([]);
    }
  };
  useEffect(() => {
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const seats = [0, 1, 2, 3];
  const myName = SEAT_NAME[0]!;
  void myName;

  // 相对座位：0=我(下) 1=下家(右) 2=对家(上) 3=上家(左)
  const relOf = (seatNo: number): number => (seatNo - s.viewerSeat + 4) % 4;
  const seatByRel = (rel: number): PlayerPublicInfo => s.players[(s.viewerSeat + rel) % 4]!;
  // 桌面出牌的“展示停留”：新的一手到达后，上一手至少停留 MIN_PLAY_VISIBLE_MS 再被替换，
  // 避免电脑连续快速出牌时牌面一闪而过（DECISIONS I48）。只影响显示节奏，不影响对局逻辑。
  // 轮到我操作时必须立即显示真实桌面（避免依据过期的牌面做决策）；其余时候才应用“至少停留 3 秒”的节奏
  const shownTrick = useDelayedTrick(view.trick, view.snapshot.matchInfo.matchState, myAction === "play");
  const playedOf = (p: PlayerPublicInfo): CardDto[] | null => shownTrick.find((t) => t.seatNo === p.seatNo)?.cards ?? null;
  const myPlayed = playedOf(me);

  return (
    <div className="table" onContextMenu={(e) => e.preventDefault()}>
      {/* ---------- 第二行：对家（独立整行） ---------- */}
      <div className="zone zone-partner">
        <SeatView p={seatByRel(2)} rel="partner" compact />
      </div>

      {/* ---------- 第三行：左（上家）· 出牌区 · 右（下家） ---------- */}
      <div className="zone zone-middle">
        <div className="side side-left">
          <SeatView p={seatByRel(3)} rel="left" compact />
        </div>
        <div className="center">
          {/* 本机提示栏：浮动在中央区域（我方一侧），不嵌入牌面区（DECISIONS I83） */}
          <div className="action-preview-float" data-testid="action-preview">
            {myAction === "play" && preview ? `将出：${PATTERN_LABEL[preview.type] ?? preview.type}` : myAction === "tribute" ? "请选择一张牌进贡" : myAction === "return" ? "请选择一张牌还贡" : ""}
          </div>
          {/* 进贡 / 还贡阶段：只对“当前需要操作的人”显示倒计时；其他人看到等待提示。
              同时展示进贡关系（谁贡给谁），解决“看不出谁供了谁”的问题（DECISIONS I47）。 */}
          {(phase === "R_TRIBUTE_WAIT" || phase === "R_RETURN_TRIBUTE_WAIT") && (
            <TributeBanner s={s} myAction={myAction} remaining={remaining} actingNickname={s.players[view.actingSeat ?? s.table.currentTurnSeat]?.nickname ?? ""} />
          )}
          {/* 抗贡提示：头游出牌后自动消失（此时本圈已有人出牌，DECISIONS I85） */}
          {phase === "R_PLAYING" && s.roundState.tribute.mode === "ANTI_TRIBUTE" && view.trick.length === 0 && (
            <div className="banner jiefeng">抗贡成功！头游先出</div>
          )}
          {phase === "R_PLAYING" && (
            <div className="round-info">
              第 <b>{s.matchInfo.roundNo}</b> 局 · 打 <b className="level">{s.matchInfo.levelRank >= 14 ? "A" : s.matchInfo.levelRank}</b>
            </div>
          )}
          {/* 本圈各家出牌显示在各自区域；此处仅显示本轮归属提示 */}
          {s.table.lastTrickWinnerSeat !== null && s.table.lastTrickWinnerSeat !== s.viewerSeat && view.trick.length > 0 && (
            <div className="round-info" style={{ opacity: 0.75 }}>
              当前最大：{s.players[s.table.lastTrickWinnerSeat]!.nickname} · {PATTERN_LABEL[s.table.lastTrickPattern?.type ?? ""] ?? ""}
            </div>
          )}
          {/* 出牌区：四家出的牌按方位靠各自一侧摆放；“不要”也显示在中央区对应方位（DECISIONS I80） */}
          {(() => {
            const slots: Array<{ cls: string; seat: PlayerPublicInfo; cards: CardDto[] | null }> = [
              { cls: "play-bottom", seat: me, cards: myPlayed },
              { cls: "play-top", seat: seatByRel(2), cards: playedOf(seatByRel(2)) },
              { cls: "play-left", seat: seatByRel(3), cards: playedOf(seatByRel(3)) },
              { cls: "play-right", seat: seatByRel(1), cards: playedOf(seatByRel(1)) },
            ];
            const actingSeat = s.table.currentTurnSeat;
            return slots.map((sl) => {
              const passed = s.table.passedSeats.includes(sl.seat.seatNo);
              // 轮到某方时，隐藏该方前面出的牌（改为只显示其倒计时徽标，DECISIONS I81）
              const isActing = actingSeat !== null && actingSeat === sl.seat.seatNo && active;
              if (isActing) return null;
              if (!sl.cards && !passed) return null;
              return (
                <div key={sl.cls} className={`play-slot ${sl.cls}`} data-testid={`slot-${sl.cls}`}>
                  {sl.cards
                    ? sl.cards.map((c) => <PlayingCard key={c.id} card={c} small />)
                    : <span className="pass">不要</span>}
                </div>
              );
            });
          })()}
          {/* 倒计时徽标：出现在当前行动者一侧（在中央区内靠该玩家方位，DECISIONS I73） */}
          {phase === "R_PLAYING" && active && remaining > 0 && (
            <div
              className={`turn-clock pos-${["bottom", "right", "top", "left"][((s.table.currentTurnSeat - s.viewerSeat) % 4 + 4) % 4]}`}
              data-testid="turn-clock"
            >
              {remaining}s
            </div>
          )}
          {phase === "R_ROUND_OVER" && s.roundState.settlement && <SettlementPanel s={s} onStartNext={() => actions.startNextRound()} />}
          {s.matchInfo.matchState === "MATCH_ENDED" && (
            <div className="banner">
              🎉 <b>{s.matchInfo.matchWinnerTeam === me.team ? "我方获胜" : "对方获胜"}</b> · 成功过 A
            </div>
          )}
          {/* “轮到你出牌”提示已去掉：倒计时徽标出现在我方一侧即表示轮到本机（DECISIONS I73） */}
        </div>
        <div className="side side-right">
          <SeatView p={seatByRel(1)} rel="right" compact />
        </div>
      </div>

      {/* ---------- 第四行：左=理牌功能菜单（图标+气泡）| 右=本机牌面（右上角叠加操作图标） ---------- */}
      <div className="zone zone-me">
        {/* 本机提示栏：浮动在中央出牌区（DECISIONS I83），不占用牌面上方的独立行 */}

        <div className="hand" onMouseLeave={() => (dragFrom.current = null)}>
          {/* 操作按钮：图标化叠加在牌面右上侧（DECISIONS I71） */}
          <div className="hand-actions" data-testid="controls">
            {canPass && (
              <button className="icon-btn" disabled={view.pending} onClick={() => actions.pass()} title="不出（ESC）" aria-label="不出">
                <span className="ico">✋</span>
                <span className="lbl">不出</span>
              </button>
            )}
            <button className="icon-btn" disabled={view.pending || !canHint} onClick={() => actions.requestHint()} title="提示并选中可出的牌（再次点击切换下一组）" aria-label="提示">
              <span className="ico">💡</span>
              <span className="lbl">提示</span>
            </button>
            <button className="icon-btn primary" disabled={view.pending || !canSubmit} onClick={submit} title="出牌（空格）" aria-label={submitLabel}>
              <span className="ico">{myAction === "tribute" ? "🎁" : myAction === "return" ? "↩" : "🃏"}</span>
              <span className="lbl">{submitLabel}</span>
            </button>
            <button className={`icon-btn ${me.isHostage ? "danger" : ""}`} disabled={!active || me.isBot || view.pending} onClick={() => actions.toggleHostage(!me.isHostage)} data-testid="hostage-btn" title={me.isHostage ? "取消托管" : "托管"} aria-label={me.isHostage ? "取消托管" : "托管"}>
              <span className="ico">{me.isHostage ? "🔓" : "🤖"}</span>
              <span className="lbl">{me.isHostage ? "取消托管" : "托管"}</span>
            </button>
          </div>
          <div className="tools">
            <button className="tool-btn" data-tip="默认理牌" onClick={() => setSortMode("default")} title="默认理牌：炸弹与同花顺置左" aria-label="默认理牌">
              ⟷
            </button>
            <button className="tool-btn" data-tip="同花顺优先" onClick={() => setSortMode("flush")} title="同花顺优先" aria-label="同花顺优先">
              ♠♥
            </button>
            <button className="tool-btn" data-tip="炸弹优先" onClick={() => setSortMode("bomb")} title="炸弹优先" aria-label="炸弹优先">
              💣
            </button>
            <button className="tool-btn" data-tip="清空选择（ESC）" onClick={() => actions.setSelection([])} title="取消选牌（ESC）" aria-label="清空选择">
              ✕
            </button>
            <button
              className="ghost"
              data-testid="make-group"
              disabled={view.selectedIds.length < 2}
              onClick={makeGroup}
              title="把选中的牌组成一组（出牌时整体选中）"
            >
              组牌
            </button>
            {groups.length > 0 && (
              <button className="ghost" data-testid="ungroup-all" onClick={() => setGroups(dissolveAll(groups))} title="把所有组合恢复为普通牌">
                全部恢复
              </button>
            )}
          </div>
          {columns.map((col, idx) => {
            const groupOfCol = groups.find((g) => g.cardIds.length === col.cards.length && g.cardIds.every((id) => col.cards.some((c) => c.id === id)));
            const isGroupCol = !!groupOfCol && (col.label?.startsWith("组合") || !!groupOfCol);
            return (
            <div key={`${col.label ?? "c"}-${idx}`} className={`column ${isGroupCol ? "grouped" : ""}`} onMouseDown={() => (dragFrom.current = null)}>
              {col.label && <span className="label">{col.label}</span>}
              {groupOfCol && (
                <button
                  className="ghost group-toggle"
                  data-testid={`ungroup-${groupOfCol.id}`}
                  title="恢复：把该组合打散"
                  onClick={(e) => {
                    e.stopPropagation();
                    breakGroup(groupOfCol.id);
                  }}
                >
                  恢复
                </button>
              )}
              {col.cards.map((c) => {
                const sel = view.selectedIds.includes(c.id);
                const lock = locked(c);
                const isHint = hintIds?.includes(c.id) ?? false;
                return (
                  <PlayingCard
                    key={c.id}
                    card={c}
                    className={`${sel ? "selected" : ""} ${lock ? "dim" : ""} ${isHint ? "highlight" : ""}`}
                    onClick={(e) => {
                      if (lock) return;
                      if (isGroupCol && groupOfCol) {
                        // 组合列：点击任何一张牌 = 整组选中/取消（整体出牌入口）
                        toggleGroupSelection(groupOfCol.id);
                        return;
                      }
                      if (e.detail >= 2) onColumnClick(idx, col.cards);
                      else onColumnClick(idx, col.cards, c.id);
                    }}
                    title={cardLabel(c)}
                  >
                    {isReturnMe && eligibleReturn.has(c.id) && c.id === s.roundState.tribute.eligibleReturnIds[0] && <span className="rec">推荐</span>}
                  </PlayingCard>
                );
              })}
            </div>
          );
        })}
          {s.myHand.length === 0 && <div style={{ alignSelf: "center", color: "var(--muted)" }}>手牌已出完</div>}
          <span className="hand-count">{flattenColumns(columns).length} 张</span>
        </div>
      </div>
    </div>
  );
}

function SeatView({
  p,
  rel,
  compact = false,
}: {
  p: PlayerPublicInfo;
  rel: string;
  /** 紧凑模式（上方三个座位） */
  compact?: boolean;
}) {
  // 剩牌数只在 ≤10 张时显示（DECISIONS I64）；0 张（出完）不显示
  const showRemaining = p.remainingCount > 0 && p.remainingCount <= 10;
  const lowHand = p.remainingCount <= 2;
  const rankLabel = p.finishedRank ? `${["头游", "二游", "三游", "末游"][p.finishedRank - 1]}` : null;
  return (
    <div className={`seat seat-${rel} ${compact ? "compact" : ""}`} data-seat={p.seatNo} data-testid={`seat-${p.seatNo}`}>
      <div className="name">
        <Avatar seed={p.avatarSeed} />
        <span className="nick" data-testid={`seat-nick-${p.seatNo}`}>{p.nickname}</span>
        {p.rankTier && <span className="pill tier">{TIER_NAMES[p.rankTier] ?? p.rankTier}</span>}
        {showRemaining && <span className={`pill ${lowHand ? "warn" : ""}`} data-testid={`remaining-${p.seatNo}`}>剩 {p.remainingCount} 张</span>}
        {p.isBot && <span className="pill" title="电脑玩家">AI</span>}
        {p.isHostage && <span className="pill hostage">托管</span>}
        {!p.isOnline && !p.isBot && <span className="pill">离线</span>}
        {rankLabel && <span className="pill">{rankLabel}</span>}
      </div>
      {/* “不要”气泡已移至中央出牌区（DECISIONS I80），信息栏不显示牌面状态 */}
    </div>
  );
}

function SettlementPanel({ s, onStartNext }: { s: ViewSnapshot; onStartNext: () => void }) {
  const st = s.roundState.settlement!;
  const names = (seat: number) => s.players[seat]!.nickname;
  const resultText = st.resultType === "DOUBLE_DOWN" ? "双下 +3 级" : st.resultType === "SINGLE_DOWN" ? "单下 +2 级" : "+1 级";
  return (
    <div className="panel" style={{ width: "min(480px, 90%)" }}>
      <h2>第 {st.roundNo} 局结算</h2>
      <div className="rank-list">
        {st.finishedOrder.map((seat, i) => (
          <div key={seat}>
            <div>{["头游", "二游", "三游", "末游"][i]}</div>
            <b>{names(seat)}</b>
          </div>
        ))}
      </div>
      <div>
        {st.winTeam === s.players[s.viewerSeat]!.team ? "我方" : "对方"}获胜 · {resultText}
        {st.levelRank === 14 && st.winTeam === (st.nextAttackTeam) && <span style={{ color: "var(--gold)" }}> · {st.passedA ? "成功过 A！" : "打 A 未过"}</span>}
      </div>
      <div style={{ color: "var(--muted)" }}>
        级别：我方 {st.nextTeamLevels[s.players[s.viewerSeat]!.team]!} / 敌方 {st.nextTeamLevels[1 - s.players[s.viewerSeat]!.team]!}
      </div>
      {s.matchInfo.matchState !== "MATCH_ENDED" && (
        <button className="primary" onClick={onStartNext}>
          开始下一局
        </button>
      )}
    </div>
  );
}

/** 进贡/还贡阶段提示条：显示进贡关系 + 仅当前操作者的倒计时 */
function TributeBanner({ s, myAction, remaining, actingNickname }: { s: ViewSnapshot; myAction: "play" | "tribute" | "return" | "none"; remaining: number; actingNickname: string }) {
  const t = s.roundState.tribute;
  const nameOf = (seatNo: number): string => s.players[seatNo]?.nickname ?? `座位${seatNo + 1}`;
  const tribute = phaseIs(s, "R_TRIBUTE_WAIT");
  // 进贡关系：targets 为 { 进贡者座位: 受贡者座位 }
  const pairs = Object.entries(t.targets)
    .map(([from, to]) => [Number(from), Number(to)] as [number, number])
    .filter(([from, to]) => Number.isInteger(from) && Number.isInteger(to));
  const mine = myAction === "tribute" || myAction === "return";
  return (
    <div className="banner tribute-banner" data-testid="tribute-banner">
      <div className="tribute-title">
        【{tribute ? "进贡" : "还贡"}阶段】
        {mine ? (
          <b>{myAction === "tribute" ? (t.isReturnFallback ? "" : "请选择一张最大的牌进贡（红桃级牌不可进贡）") : t.isReturnFallback ? "全手牌均大于 10，须还最小的牌" : "请选择一张 10 及以下的牌还贡"}</b>
        ) : (
          <span>
            等待 <b>{actingNickname}</b> {tribute ? "进贡" : "还贡"}…
          </span>
        )}
      </div>
      {pairs.length > 0 && (
        <div className="tribute-map" data-testid="tribute-map">
          {pairs.map(([giver, receiver]) => (
            <span key={`${giver}-${receiver}`} className="tribute-pair">
              {tribute ? (
                <>
                  {nameOf(giver)} 进贡给 {nameOf(receiver)}
                  {t.pendingGivers.includes(giver) ? "（待进贡）" : ""}
                </>
              ) : (
                <>
                  {nameOf(giver)} 进贡给 {nameOf(receiver)}，{nameOf(receiver)} 还贡给 {nameOf(giver)}
                  {t.pendingReceivers.includes(receiver) ? "（待还贡）" : ""}
                </>
              )}
            </span>
          ))}
        </div>
      )}
      {mine && (
        <span className="countdown">
          {remaining}s
        </span>
      )}
    </div>
  );
}

function phaseIs(s: ViewSnapshot, phase: string): boolean {
  return s.roundState.roundState === phase;
}

const MIN_PLAY_VISIBLE_MS = 3000;

/**
 * 让“最近一手出牌”至少在桌面上停留 MIN_PLAY_VISIBLE_MS。
 * 当新一手到达而旧牌展示时间不足时，延迟到满 3 秒再切换；对局结束/进入新一局时立即清空。
 */
function useDelayedTrick(trick: TrickPlay[], matchState: string, urgent: boolean): TrickPlay[] {
  const [shown, setShown] = useState<TrickPlay[]>(trick);
  const shownAt = useRef<number>(Date.now());
  const latest = useRef(trick);
  latest.current = trick;
  useEffect(() => {
    // 对局结束、桌面被清空，或轮到我操作（urgent）：立即同步，不做延迟
    if (matchState !== "MATCH_ACTIVE" || trick.length === 0 || urgent) {
      setShown(trick);
      shownAt.current = Date.now();
      return;
    }
    const currentKey = shown.map((t) => `${t.seatNo}:${t.cards.map((c) => c.id).join(",")}`).join("|");
    const nextKey = trick.map((t) => `${t.seatNo}:${t.cards.map((c) => c.id).join(",")}`).join("|");
    if (currentKey === nextKey) return;
    // 桌面为空（新一手开圈）时立即显示，不做停留延迟（DECISIONS I74）
    if (shown.length === 0) {
      setShown(trick);
      shownAt.current = Date.now();
      return;
    }
    const elapsed = Date.now() - shownAt.current;
    if (elapsed >= MIN_PLAY_VISIBLE_MS) {
      setShown(trick);
      shownAt.current = Date.now();
      return;
    }
    const timer = setTimeout(() => {
      setShown(latest.current);
      shownAt.current = Date.now();
    }, MIN_PLAY_VISIBLE_MS - elapsed);
    return () => clearTimeout(timer);
  }, [trick, matchState, urgent]);
  return shown;
}
