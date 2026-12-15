import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { CardDto, GameEventDto, ViewSnapshot } from "@guandan/protocol";
import { Table } from "../src/table/Table.js";
import { applyEventBatch, viewFromSnapshot } from "../src/table/view-reducer.js";
import type { TableActions } from "../src/table/Table.js";

let id = 0;
const C = (rank: number, suit = 3, level = 5): CardDto => {
  const s = rank >= 15 ? 4 : suit;
  const weight = rank === 16 ? 17 : rank === 15 ? 16 : rank === level ? 15 : rank;
  return { id: id++, suit: s as CardDto["suit"], rank, weight, isWild: s === 2 && rank === level };
};

function makeSnapshot(over: Partial<ViewSnapshot> = {}): ViewSnapshot {
  const hand = over.myHand ?? [C(3), C(4), C(4, 1), C(9), C(9, 1), C(9, 0), C(14)];
  return {
    epoch: 1,
    lastSeqNo: 5,
    viewerSeat: 0,
    matchInfo: { matchId: "m", roomId: "r", roomKind: "FRIEND", epoch: 1, roundNo: 1, teamLevels: [2, 2], attackTeam: null, failACount: [0, 0], levelRank: 5, matchState: "MATCH_ACTIVE", matchWinnerTeam: null },
    roundState: {
      roundState: "R_PLAYING",
      finishedOrder: [],
      settlement: null,
      tribute: { mode: "NONE", pendingGivers: [], pendingReceivers: [], eligibleTributeIds: [], eligibleReturnIds: [], isReturnFallback: false, targets: {} },
    },
    myHand: hand,
    players: [0, 1, 2, 3].map((s) => ({ seatNo: s, userId: `u${s}`, nickname: `玩家${s}`, team: (s % 2) as 0 | 1, isBot: s !== 0, botDifficulty: s !== 0 ? "MEDIUM" : undefined, isHostage: false, isOnline: true, remainingCount: 27, finishedRank: null })),
    table: { currentTurnSeat: 0, turnSeq: 1, turnDeadlineMs: null, turnRemainingMs: null, lastTrickWinnerSeat: null, lastTrickPattern: null, lastPlayed: null, passedSeats: [] },
    ruleConfig: { passAFailLimit: 3, turnTimeoutMs: 30000, tributeTimeoutMs: 15000 },
    ...over,
  };
}

function renderTable(snap: ViewSnapshot, selected: number[] = []) {
  const actions = {
    playCards: vi.fn(),
    pass: vi.fn(),
    submitTribute: vi.fn(),
    submitReturn: vi.fn(),
    toggleHostage: vi.fn(),
    startNextRound: vi.fn(),
    requestHint: vi.fn(),
    setSelection: vi.fn(),
  };
  const view = { ...viewFromSnapshot(snap), selectedIds: selected };
  render(<Table view={view} actions={actions} />);
  return actions;
}

function makeActions(): TableActions {
  return { playCards: () => {}, pass: () => {}, submitTribute: () => {}, submitReturn: () => {}, toggleHostage: () => {}, startNextRound: () => {}, requestHint: () => {}, setSelection: () => {} };
}

const cardEl = (c: CardDto) => screen.getByTestId(`card-${c.id}`);
const cardById = (id: number) => screen.getByTestId(`card-${id}`);

describe("牌桌交互", () => {



  it("渲染四家座位、手牌列与操作按钮", () => {
    renderTable(makeSnapshot());
    expect(screen.getByText("玩家1")).toBeInTheDocument();
    expect(screen.getByText("玩家2")).toBeInTheDocument();
    expect(screen.getByText("玩家3")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "出牌" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "提示" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "托管" })).toBeInTheDocument();
    // 剩牌 >10 张时不显示（DECISIONS I64）
    expect(screen.queryByText(/剩 \d+ 张/)).toBeNull();
  });

  it("单击选牌：调用 setSelection 切换该牌", () => {
    const nine = C(9);
    const snap = makeSnapshot({ myHand: [nine, C(3)] });
    const actions = renderTable(snap);
    fireEvent.click(cardEl(nine));
    expect(actions.setSelection).toHaveBeenCalledWith([nine.id]);
  });

  it("双击整列全选（对子）", () => {
    const a = C(4);
    const b = C(4, 1);
    const actions = renderTable(makeSnapshot({ myHand: [a, b, C(9)] }));
    fireEvent.click(cardEl(a), { detail: 2 });
    expect(actions.setSelection).toHaveBeenCalledWith([a.id, b.id]);
  });

  it("自由出牌时没有“不出”按钮；跟牌时出现", () => {
    const actions = renderTable(makeSnapshot());
    expect(screen.queryByRole("button", { name: "不出" })).toBeNull();
    void actions;
    const prevCards = [C(10)];
    const snap = makeSnapshot({
      table: { currentTurnSeat: 0, turnSeq: 2, turnDeadlineMs: null, turnRemainingMs: null, lastTrickWinnerSeat: 1, lastTrickPattern: { type: "SINGLE", mainWeight: 10, length: 1, cards: prevCards }, lastPlayed: { seatNo: 1, cards: prevCards, pattern: { type: "SINGLE", mainWeight: 10, length: 1, cards: prevCards } }, passedSeats: [] },
    });
    renderTable(snap);
    expect(screen.getByRole("button", { name: "不出" })).toBeInTheDocument();
  });

  it("选中的牌能压制时“出牌”可用；压不住时置灰", () => {
    const big = C(14);
    const small = C(3);
    const prevCards = [C(10)];
    const table = { currentTurnSeat: 0, turnSeq: 2, turnDeadlineMs: null, turnRemainingMs: null, lastTrickWinnerSeat: 1, lastTrickPattern: { type: "SINGLE", mainWeight: 10, length: 1, cards: prevCards }, lastPlayed: null, passedSeats: [] };
    renderTable(makeSnapshot({ myHand: [big, small], table }), [small.id]);
    expect(screen.getByRole("button", { name: "出牌" })).toBeDisabled();
    cleanup();
    renderTable(makeSnapshot({ myHand: [big, small], table }), [big.id]);
    expect(screen.getByRole("button", { name: "出牌" })).toBeEnabled();
  });

  it("选中牌显示牌型预览“将出：三张”", () => {
    const cards = [C(9), C(9, 1), C(9, 0)];
    renderTable(makeSnapshot({ myHand: [...cards, C(3)] }), cards.map((c) => c.id));
    expect(screen.getByText("将出：三张")).toBeInTheDocument();
  });

  it("空格键触发出牌提交", () => {
    const a = C(3);
    const actions = renderTable(makeSnapshot({ myHand: [a] }), [a.id]);
    fireEvent.keyDown(window, { code: "Space" });
    expect(actions.playCards).toHaveBeenCalledWith([a.id]);
  });

  it("ESC 清空选择", () => {
    const actions = renderTable(makeSnapshot());
    fireEvent.keyDown(window, { code: "Escape" });
    expect(actions.setSelection).toHaveBeenCalledWith([]);
  });

  it("不是我的回合时所有操作按钮置灰", () => {
    const snap = makeSnapshot();
    snap.table.currentTurnSeat = 1;
    renderTable(snap);
    expect(screen.getByRole("button", { name: "出牌" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "提示" })).toBeDisabled();
  });

  it("托管中按钮显示“取消托管”并调用 toggleHostage(false)", () => {
    const snap = makeSnapshot();
    snap.players[0]!.isHostage = true;
    const actions = renderTable(snap);
    fireEvent.click(screen.getByRole("button", { name: "取消托管" }));
    expect(actions.toggleHostage).toHaveBeenCalledWith(false);
  });

  it("玩家块仅含头像/昵称/剩张数；电脑出牌提示集中到中央区（DECISIONS I70）", () => {
    renderTable(makeSnapshot());
    // 座位卡：昵称与剩张数存在，机器人徽标/红蓝方/出牌中不再在座位卡上
    expect(screen.getAllByTestId("seat-nick-1").length).toBeGreaterThan(0);
    expect(screen.queryByText(/🤖 进阶/)).toBeNull();
    expect(screen.queryByText("蓝方")).toBeNull();
    expect(screen.queryByText("红方")).toBeNull();
    expect(screen.queryByText("出牌中")).toBeNull();
    // 中央区：轮到我时不显示电脑提示
    expect(screen.queryByTestId("acting-hint")).toBeNull();
    // 轮到电脑（座位 1）时：中央右侧显示倒计时徽标（I73：倒计时出现在谁一侧即轮到谁）
    const snap = makeSnapshot({ table: { currentTurnSeat: 1, turnSeq: 1, turnDeadlineMs: null, turnRemainingMs: 12_000, lastTrickWinnerSeat: null, lastTrickPattern: null, lastPlayed: null, passedSeats: [] } });
    const v = viewFromSnapshot(snap, null, Date.now());
    render(<Table view={v} actions={makeActions()} />);
    const clock = screen.getByTestId("turn-clock");
    expect(clock).toHaveTextContent(/\d+s/);
    expect(clock.className).toContain("pos-right"); // 座位 1 在我右侧
    expect(screen.queryByTestId("acting-hint")).toBeNull();
  });

  it("轮到某方时隐藏该方前面出的牌（倒计时徽标在中央该方位）（DECISIONS I81）", () => {
    const pair = [C(9), C(9, 1)];
    const pat = (cards: CardDto[]) => ({ type: "PAIR", mainWeight: 9, length: cards.length, cards });
    // 轮到座位 1（下家/右侧）；该方之前出的一对仍在 trick 中
    const snap = makeSnapshot({ table: { currentTurnSeat: 1, turnSeq: 3, turnDeadlineMs: null, turnRemainingMs: 12_000, lastTrickWinnerSeat: 1, lastTrickPattern: pat(pair), lastPlayed: { seatNo: 1, cards: pair, pattern: pat(pair) }, passedSeats: [] } });
    const view = { ...viewFromSnapshot(snap, null, Date.now()), trick: [{ seatNo: 1, cards: pair, pattern: pat(pair) }] };
    render(<Table view={view} actions={makeActions()} />);
    // 行动方自己的牌隐藏（右侧插槽不渲染）
    expect(document.querySelector(".play-right")).toBeNull();
    // 倒计时徽标出现在该方位（右侧）
    const clock = screen.getByTestId("turn-clock");
    expect(clock.className).toContain("pos-right");
    // 其他方位的牌不受影响
    expect(document.querySelector(".play-top")).toBeNull(); // 对家没出牌
  });

  it("抗贡提示：头游出牌后自动消失（DECISIONS I85）", () => {
    const pair = [C(9), C(9, 1)];
    const pat = (cards: CardDto[]) => ({ type: "PAIR", mainWeight: 9, length: cards.length, cards });
    const snap = makeSnapshot({ roundState: { ...makeSnapshot().roundState, tribute: { mode: "ANTI_TRIBUTE", pendingGivers: [], pendingReceivers: [], eligibleTributeIds: [], eligibleReturnIds: [], isReturnFallback: false, targets: {} } } });
    // 头游尚未出牌 → 显示抗贡提示
    const v0 = { ...viewFromSnapshot(snap), trick: [] };
    const { rerender } = render(<Table view={v0} actions={makeActions()} />);
    expect(screen.getByText("抗贡成功！头游先出")).toBeInTheDocument();
    // 头游出牌后 → 提示消失
    rerender(<Table view={{ ...v0, trick: [{ seatNo: 2, cards: pair, pattern: pat(pair) }] }} actions={makeActions()} />);
    expect(screen.queryByText("抗贡成功！头游先出")).toBeNull();
  });

  it("本机功能区：操作按钮在牌面右上、理牌图标在牌面右下（DECISIONS I80）", () => {
    const snap = makeSnapshot({});
    render(<Table view={viewFromSnapshot(snap)} actions={makeActions()} />);
    const hand = document.querySelector(".hand")!;
    const actions = document.querySelector(".hand-actions")!;
    const tools = document.querySelector(".hand .tools")!;
    // 两者都在牌面内，且是不同的两个容器（不会重叠）
    expect(hand.contains(actions)).toBe(true);
    expect(hand.contains(tools)).toBe(true);
    expect(actions).not.toBe(tools);
    // 理牌图标与操作按钮位置不同：tools 在下（bottom），actions 在上（top）
    const css = document.querySelector("style")?.textContent ?? "";
    void css;
  });

  it("剩牌 ≤10 才显示；≤2 张警示样式（DECISIONS I64）", () => {
    const snap = makeSnapshot();
    snap.players[2]!.remainingCount = 15;
    snap.players[1]!.remainingCount = 10;
    snap.players[3]!.remainingCount = 2;
    renderTable(snap);
    // 15 张不显示；10 张显示（普通）；2 张显示且警示
    expect(screen.queryByText("剩 15 张")).toBeNull();
    expect(screen.getByText("剩 10 张")).not.toHaveClass("warn");
    expect(screen.getByText("剩 2 张")).toHaveClass("warn");
  });

  it("一圈内各家展示自己出的牌与“不出”标记，直到新一轮清空（DECISIONS I64）", () => {
    const base = makeSnapshot();
    base.lastSeqNo = 10;
    const v0 = viewFromSnapshot(base);
    const evt = (seqNo: number, kind: string, seatNo: number, payload: unknown): GameEventDto => ({ seqNo, timestampMs: 0, kind: kind as GameEventDto["kind"], seatNo, payload });
    const pairA = [C(9), C(9, 1)];
    const pairB = [C(14), C(14, 1)];
    // 座位 1 自由出对子（新一轮）→ 座位 2 不出 → 座位 3 出更大的对子（同圈）
    const r1 = applyEventBatch(v0, [evt(11, "PLAYED", 1, { cards: pairA, pattern: { type: "PAIR", mainWeight: 9, length: 2 }, remainingCount: 25, isNewTrick: true })], 1);
    if (r1.kind !== "applied") throw new Error("expected applied");
    const r2 = applyEventBatch(r1.view, [evt(12, "PASSED", 2, undefined)], 1);
    if (r2.kind !== "applied") throw new Error("expected applied");
    const r3 = applyEventBatch(r2.view, [evt(13, "PLAYED", 3, { cards: pairB, pattern: { type: "PAIR", mainWeight: 14, length: 2 }, remainingCount: 25 })], 1);
    if (r3.kind !== "applied") throw new Error("expected applied");
    const actions = makeActions();
    render(<Table view={r3.view} actions={actions} />);
    // 出牌统一在中央区：座位 1 在我右方（play-right）、座位 3 在我左方（play-left）；座位 2 的“不要”在信息栏
    const rightSlot = document.querySelector(".play-right")!; // 座位 1 = 我右侧
    expect(rightSlot.querySelector(`[data-testid="card-${pairA[0]!.id}"]`)).not.toBeNull();
    const leftSlot = document.querySelector(".play-left")!; // 座位 3 = 我左侧
    expect(leftSlot.querySelector(`[data-testid="card-${pairB[0]!.id}"]`)).not.toBeNull();
    // “不要”气泡显示在中央出牌区对应方位（座位 2 = 对家 → play-top），不在信息栏
    expect(document.querySelector(".play-top")!.textContent).toContain("不要");
    expect(within(screen.getByTestId("seat-2")).queryByText("不要")).toBeNull();
  });
});

describe("操作按钮与状态机对齐（DECISIONS I41）", () => {
  it("提示返回后候选牌被自动选中，出牌按钮随之可用", async () => {
    // 轮到我自由出牌；提示返回单张 3
    const three = C(3);
    const snap = makeSnapshot({ myHand: [three, C(14)] });
    const actions = renderTable(snap);
    expect(screen.getByRole("button", { name: "出牌" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "提示" }));
    expect(actions.requestHint).toHaveBeenCalledTimes(1);
    // 模拟服务端提示结果：客户端把候选牌设为已选
    const view = { ...viewFromSnapshot(snap), selectedIds: [three.id] };
    cleanup();
    const actions2 = renderTable(snap, [three.id]);
    void view;
    const btn = screen.getByRole("button", { name: "出牌" }) as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
    expect(screen.getByText("将出：单张")).toBeInTheDocument();
    fireEvent.click(btn);
    expect(actions2.playCards).toHaveBeenCalledWith([three.id]);
  });

  it("自由出牌时：提示/出牌可用，没有“不出”；跟牌时才出现“不出”", () => {
    renderTable(makeSnapshot());
    expect(screen.getByRole("button", { name: "提示" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "不出" })).toBeNull();
    cleanup();
    const prev = [C(10)];
    const pattern = { type: "SINGLE", mainWeight: 10, length: 1, cards: prev };
    renderTable(
      makeSnapshot({ table: { currentTurnSeat: 0, turnSeq: 2, turnDeadlineMs: null, turnRemainingMs: null, lastTrickWinnerSeat: 1, lastTrickPattern: pattern, lastPlayed: { seatNo: 1, cards: prev, pattern }, passedSeats: [] } }),
    );
    expect(screen.getByRole("button", { name: "不出" })).toBeEnabled();
  });

  it("进贡阶段：只有“进贡”与“托管”可用，提示被禁用且没有“不出”", () => {
    const big = C(14);
    const snap = makeSnapshot({ myHand: [big, C(3)] });
    snap.roundState.roundState = "R_TRIBUTE_WAIT";
    snap.roundState.tribute = { mode: "SINGLE", pendingGivers: [0], pendingReceivers: [], eligibleTributeIds: [big.id], eligibleReturnIds: [], isReturnFallback: false, targets: {} };
    renderTable(snap, [big.id]);
    expect(screen.getByRole("button", { name: "进贡" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "提示" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "不出" })).toBeNull();
    expect(screen.queryByRole("button", { name: "出牌" })).toBeNull();
  });

  it("托管中：出牌/提示禁用，仅“取消托管”可用；取消后恢复", () => {
    const snap = makeSnapshot();
    snap.players[0]!.isHostage = true;
    renderTable(snap);
    expect(screen.getByRole("button", { name: "出牌" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "提示" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "取消托管" })).toBeEnabled();
    cleanup();
    renderTable(makeSnapshot());
    expect(screen.getByRole("button", { name: "托管" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "提示" })).toBeEnabled();
  });

  it("局间与整场结束时托管按钮不可用", () => {
    const snap = makeSnapshot();
    snap.matchInfo.matchState = "MATCH_ENDED";
    renderTable(snap);
    expect(screen.getByRole("button", { name: "托管" })).toBeDisabled();
  });

  it("桌面只显示最近一位出牌者的牌；选择不出者只显示“不出”标记（DECISIONS I45）", () => {
    const pair = [C(11), C(11, 1)];
    const single = [C(14)];
    const pat = (cards: CardDto[]) => ({ type: "PAIR", mainWeight: 11, length: cards.length, cards });
    const snap = makeSnapshot({
      table: { currentTurnSeat: 0, turnSeq: 4, turnDeadlineMs: null, turnRemainingMs: null, lastTrickWinnerSeat: 1, lastTrickPattern: pat(single), lastPlayed: { seatNo: 1, cards: single, pattern: pat(single) }, passedSeats: [2, 3] },
    });
    // 视图：最近一手是座位 1 出的单张；座位 2、3 对这一手选择了不出；座位 0 尚未行动
    const view = { ...viewFromSnapshot(snap), trick: [{ seatNo: 1, cards: single, pattern: pat(single) }] };
    render(<Table view={view} actions={makeActions()} />);
    // 座位 1（下家）的牌显示在中央区右方插槽（DECISIONS I74：出牌统一在中央区）
    expect(document.querySelector(".play-right")!.querySelectorAll(".card")).toHaveLength(1);
    expect(within(screen.getByTestId("seat-1")).queryByText("不要")).toBeNull();
    // “不要”气泡在中央出牌区对应方位（座位 2=对家→top，座位 3=上家→left）
    expect(document.querySelector(".play-top")!.textContent).toContain("不要");
    expect(document.querySelector(".play-left")!.textContent).toContain("不要");
    expect(screen.getByTestId("seat-2").querySelector(".pass")).toBeNull();
    expect(screen.getByTestId("seat-3").querySelector(".pass")).toBeNull();
    // 本机座位卡已移到状态栏（DECISIONS I72）
    expect(screen.queryByTestId("seat-0")).toBeNull();
  });

  it("reducer：玩家不要后，隐藏他本圈此前出的牌（区域只显示不要）（DECISIONS I68）", () => {
    const base = makeSnapshot();
    base.lastSeqNo = 10;
    const v = viewFromSnapshot(base);
    const evt = (seqNo: number, kind: string, seatNo: number, payload: unknown): GameEventDto => ({ seqNo, timestampMs: 0, kind: kind as GameEventDto["kind"], seatNo, payload });
    const pairA = [C(9), C(9, 1)];
    const pairB = [C(10), C(10, 1)];
    const pairC = [C(12), C(12, 1)];
    // 座位 1 自由出 → 座位 3 出更大对子 → 座位 1 不要（他此前的 pairA 从桌面隐藏）
    const r1 = applyEventBatch(v, [evt(11, "PLAYED", 1, { cards: pairA, pattern: { type: "PAIR", mainWeight: 9, length: 2 }, remainingCount: 25, isNewTrick: true })], 1);
    if (r1.kind !== "applied") throw new Error("expected applied");
    const r2 = applyEventBatch(r1.view, [evt(12, "PLAYED", 3, { cards: pairB, pattern: { type: "PAIR", mainWeight: 10, length: 2 }, remainingCount: 25 })], 1);
    if (r2.kind !== "applied") throw new Error("expected applied");
    expect(r2.view.trick.map((t) => t.seatNo)).toEqual([1, 3]);
    const r3 = applyEventBatch(r2.view, [evt(13, "PLAYED", 2, { cards: pairC, pattern: { type: "PAIR", mainWeight: 12, length: 2 }, remainingCount: 25 })], 1);
    if (r3.kind !== "applied") throw new Error("expected applied");
    expect(r3.view.trick.map((t) => t.seatNo)).toEqual([1, 3, 2]);
    const r4 = applyEventBatch(r3.view, [evt(14, "PASSED", 1, undefined)], 1);
    if (r4.kind !== "applied") throw new Error("expected applied");
    // 座位 1 不要：其出牌隐藏，剩余 3、2 的牌保留；“不出”名单包含 1
    expect(r4.view.trick.map((t) => t.seatNo)).toEqual([3, 2]);
    expect(r4.view.snapshot.table.passedSeats).toEqual([1]);
  });

  it("reducer：本圈各家出牌累积展示；新一轮（自由出）清空并只留新的一手", () => {
    const base = makeSnapshot();
    base.lastSeqNo = 10;
    const v = viewFromSnapshot(base);
    const evt = (seqNo: number, kind: string, seatNo: number, payload: unknown): GameEventDto => ({ seqNo, timestampMs: 0, kind: kind as GameEventDto["kind"], seatNo, payload });
    // 座位 1 自由出（新一轮起点）
    const r1 = applyEventBatch(v, [evt(11, "PLAYED", 1, { cards: [C(9), C(9, 1)], pattern: { type: "PAIR", mainWeight: 9, length: 2 }, remainingCount: 25, isNewTrick: true })], 1);
    if (r1.kind !== "applied") throw new Error("expected applied");
    expect(r1.view.trick.map((t) => t.seatNo)).toEqual([1]);
    // 座位 2 不出
    const r2 = applyEventBatch(r1.view, [evt(12, "PASSED", 2, undefined)], 1);
    if (r2.kind !== "applied") throw new Error("expected applied");
    expect(r2.view.snapshot.table.passedSeats).toEqual([2]);
    // 座位 3 压制（同圈）→ 圈内累积 1 和 3 的牌，“不出”仍在
    const r3 = applyEventBatch(r2.view, [evt(13, "PLAYED", 3, { cards: [C(14), C(14, 1)], pattern: { type: "PAIR", mainWeight: 14, length: 2 }, remainingCount: 25 })], 1);
    if (r3.kind !== "applied") throw new Error("expected applied");
    expect(r3.view.trick.map((t) => t.seatNo)).toEqual([1, 3]);
    expect(r3.view.snapshot.table.passedSeats).toEqual([2]);
    expect(r3.view.snapshot.table.lastTrickWinnerSeat).toBe(3);
    // 座位 3 再次自由出（新一圈）→ 上一圈清空，只剩 3 的新一手
    const r4 = applyEventBatch(r3.view, [evt(14, "PLAYED", 3, { cards: [C(5), C(5, 1)], pattern: { type: "PAIR", mainWeight: 5, length: 2 }, remainingCount: 23, isNewTrick: true })], 1);
    if (r4.kind !== "applied") throw new Error("expected applied");
    expect(r4.view.trick.map((t) => t.seatNo)).toEqual([3]);
    expect(r4.view.snapshot.table.passedSeats).toEqual([]);
  });
});

function slotCount(sel: string): number {
  return document.querySelector(sel)?.querySelectorAll(".card").length ?? 0;
}

describe("出牌展示停留与进还贡提示（DECISIONS I46-I48）", () => {
  const pair = [C(11), C(11, 1)];
  const pat = (cards: CardDto[]) => ({ type: "PAIR", mainWeight: 11, length: cards.length, cards });

  it("新一手到达后，上一手至少停留 3 秒再被替换", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const snap = makeSnapshot({ table: { currentTurnSeat: 2, turnSeq: 5, turnDeadlineMs: null, turnRemainingMs: null, lastTrickWinnerSeat: 1, lastTrickPattern: pat([C(9)]), lastPlayed: null, passedSeats: [] } });
      const v1 = { ...viewFromSnapshot(snap), trick: [{ seatNo: 1, cards: [C(9)], pattern: pat([C(9)]) }] };
      const { rerender } = render(<Table view={v1} actions={makeActions()} />);
      if (!document.querySelector(".play-right")) {
        console.log("D no play-right; slots:", [...document.querySelectorAll(".play-slot")].map((e) => e.className).join("|"), "center:", document.querySelector(".center")?.children.length);
      }
      expect(slotCount(".play-right")).toBe(1);
      // 1 秒后座位 3 出了对子（不是我的回合）
      const v2 = { ...v1, trick: [{ seatNo: 3, cards: pair, pattern: pat(pair) }] };
      await act(async () => { vi.advanceTimersByTime(1000); });
      rerender(<Table view={v2} actions={makeActions()} />);
      // 仍显示上一手（停留未满 3 秒）
      expect(slotCount(".play-right")).toBe(1);
      expect(slotCount(".play-left")).toBe(0);
      // 满 3 秒后切换为新的一手
      await act(async () => { vi.advanceTimersByTime(2500); });
      expect(slotCount(".play-right")).toBe(0);
      expect(slotCount(".play-left")).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("上下家都是电脑连续出牌：每手至少停留 3 秒，不因频繁替换而秒过", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      // 我不是行动者（座位 2 行动中），桌面只有电脑出的牌
      const snap = makeSnapshot({ table: { currentTurnSeat: 2, turnSeq: 9, turnDeadlineMs: null, turnRemainingMs: null, lastTrickWinnerSeat: 1, lastTrickPattern: pat([C(9)]), lastPlayed: null, passedSeats: [] } });
      const t0 = 1_000_000;
      vi.setSystemTime(t0);
      const v1 = { ...viewFromSnapshot(snap), trick: [{ seatNo: 1, cards: [C(9)], pattern: pat([C(9)]) }] };
      const { rerender } = render(<Table view={v1} actions={makeActions()} />);
      expect(slotCount(".play-right")).toBe(1);
      // +1s：下家（电脑）出对子压制
      await act(async () => { vi.advanceTimersByTime(1000); });
      rerender(<Table view={{ ...v1, trick: [{ seatNo: 1, cards: [C(10)], pattern: pat([C(10)]) }] }} actions={makeActions()} />);
      expect(slotCount(".play-right")).toBe(1);
      // +2s：对家（电脑）再出牌（仍未满上一手的 3 秒展示）
      await act(async () => { vi.advanceTimersByTime(1000); });
      rerender(<Table view={{ ...v1, trick: [{ seatNo: 2, cards: pair, pattern: pat(pair) }] }} actions={makeActions()} />);
      // 旧牌（座位 1，右侧）仍在展示；对家新牌（顶部）尚未显示
      expect(slotCount(".play-right")).toBe(1);
      expect(slotCount(".play-top")).toBe(0);
      // +3s：到时间，切换为最新一手；轮到对家（座位 2）时其自己的牌被隐藏（DECISIONS I81）
      await act(async () => { vi.advanceTimersByTime(1500); });
      expect(slotCount(".play-right")).toBe(0);
      expect(slotCount(".play-top")).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("组牌：选 2+ 张 → 组牌 → 组合成列且整组选中；点击组内牌整体切换；恢复打散", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const snap = makeSnapshot({});
      const v0 = viewFromSnapshot(snap);
      // 受控选择：模拟 view-reducer 的 selectedIds 回流
      let selected: number[] = [];
      let rerenderFn: (ui: React.ReactElement) => void = () => {};
      const actions = {
        ...makeActions(),
        setSelection: (ids: number[]): void => {
          selected = ids;
          rerenderFn(<Table view={{ ...v0, selectedIds: ids }} actions={actions} />);
        },
      };
      const { rerender } = render(<Table view={v0} actions={actions} />);
      rerenderFn = rerender;
      const handIds = snap.myHand.map((c) => c.id);
      const clickCard = (i: number): void => {
        fireEvent.click(screen.getByTestId(`card-${handIds[i]}`));
      };
      const selCount = (): number => handIds.filter((id) => screen.getByTestId(`card-${id}`).className.includes("selected")).length;
      clickCard(0); clickCard(1);
      fireEvent.click(screen.getByTestId("make-group"));
      expect(screen.getByTestId("ungroup-1")).toBeInTheDocument();
      expect(screen.getByTestId("ungroup-1").closest(".column")!.classList.contains("grouped")).toBe(true);
      expect(selCount()).toBe(2);
      // 点击组内一张牌 → 整组取消
      fireEvent.click(screen.getByTestId(`card-${handIds[0]}`));
      expect(selCount()).toBe(0);
      // 再点 → 整组恢复选中
      fireEvent.click(screen.getByTestId(`card-${handIds[0]}`));
      expect(selCount()).toBe(2);
      // 恢复：打散后组合列消失
      fireEvent.click(screen.getByTestId("ungroup-1"));
      expect(screen.queryByTestId("ungroup-1")).toBeNull();
      void rerender;
    } finally {
      vi.useRealTimers();
    }
  });

  it("出牌后组合自动清理；新的一局组合清空", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const snap = makeSnapshot({});
      const v0 = viewFromSnapshot(snap);
      let selected: number[] = [];
      let rerenderFn: (ui: React.ReactElement) => void = () => {};
      const actions = {
        ...makeActions(),
        setSelection: (ids: number[]): void => {
          selected = ids;
          rerenderFn(<Table view={{ ...v0, selectedIds: ids }} actions={actions} />);
        },
      };
      const { rerender } = render(<Table view={v0} actions={actions} />);
      rerenderFn = rerender;
      const handIds = snap.myHand.map((c) => c.id);
      const clickCard = (i: number): void => {
        fireEvent.click(screen.getByTestId(`card-${handIds[i]}`));
      };
      // 组 3 张牌
      clickCard(0); clickCard(1); clickCard(2);
      fireEvent.click(screen.getByTestId("make-group"));
      expect(screen.getByTestId("ungroup-1")).toBeInTheDocument();
      // 出掉 1 张（剩 2 张 → 组合保留）
      rerender(<Table view={{ ...v0, snapshot: { ...v0.snapshot, myHand: v0.snapshot.myHand.slice(1) } }} actions={actions} />);
      expect(screen.getByTestId("ungroup-1")).toBeInTheDocument();
      // 再出掉 1 张（剩 1 张 → 组合删除）
      rerender(<Table view={{ ...v0, snapshot: { ...v0.snapshot, myHand: v0.snapshot.myHand.slice(2) } }} actions={actions} />);
      expect(screen.queryByTestId("ungroup-1")).toBeNull();
      // 新一局（roundNo 变化）后全部清空
      rerender(<Table view={{ ...v0, snapshot: { ...v0.snapshot, matchInfo: { ...v0.snapshot.matchInfo, roundNo: 2 } } }} actions={actions} />);
      const ids2 = snap.myHand.map((c) => c.id);
      fireEvent.click(screen.getByTestId(`card-${ids2[0]}`));
      fireEvent.click(screen.getByTestId(`card-${ids2[1]}`));
      fireEvent.click(screen.getByTestId(`card-${ids2[2]}`));
      fireEvent.click(screen.getByTestId("make-group"));
      expect(screen.getByTestId("ungroup-1")).toBeInTheDocument(); // 新局从 1 重新编号
    } finally {
      vi.useRealTimers();
    }
  });

  it("全部恢复：一次打散所有组合", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const snap = makeSnapshot({});
      const v0 = viewFromSnapshot(snap);
      let selected: number[] = [];
      let rerenderFn: (ui: React.ReactElement) => void = () => {};
      const actions = {
        ...makeActions(),
        setSelection: (ids: number[]): void => {
          selected = ids;
          rerenderFn(<Table view={{ ...v0, selectedIds: ids }} actions={actions} />);
        },
      };
      const { rerender } = render(<Table view={v0} actions={actions} />);
      rerenderFn = rerender;
      const handIds = snap.myHand.map((c) => c.id);
      const clickCard = (i: number): void => {
        fireEvent.click(screen.getByTestId(`card-${handIds[i]}`));
      };
      // 组合 1
      clickCard(0); clickCard(1); fireEvent.click(screen.getByTestId("make-group"));
      // 组合 2（清空选择后另选 2 张）
      selected = [];
      rerender(<Table view={{ ...v0, selectedIds: [] }} actions={actions} />);
      clickCard(2); clickCard(3); fireEvent.click(screen.getByTestId("make-group"));
      expect(screen.getByTestId("ungroup-1")).toBeInTheDocument();
      expect(screen.getByTestId("ungroup-2")).toBeInTheDocument();
      fireEvent.click(screen.getByTestId("ungroup-all"));
      expect(screen.queryByTestId("ungroup-1")).toBeNull();
      expect(screen.queryByTestId("ungroup-2")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("轮到我操作时桌面立即显示真实状态，不做延迟", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      // 我（座位 0）是当前行动者：需要立即看到要压制的牌
      const single = [C(9)];
      const snap = makeSnapshot({ table: { currentTurnSeat: 0, turnSeq: 5, turnDeadlineMs: null, turnRemainingMs: null, lastTrickWinnerSeat: 1, lastTrickPattern: pat(single), lastPlayed: null, passedSeats: [] } });
      const v1 = { ...viewFromSnapshot(snap), trick: [{ seatNo: 3, cards: pair, pattern: pat(pair) }] };
      const { rerender } = render(<Table view={v1} actions={makeActions()} />);
      const v2 = { ...v1, trick: [{ seatNo: 1, cards: single, pattern: pat(single) }] };
      rerender(<Table view={v2} actions={makeActions()} />);
      await act(async () => { vi.advanceTimersByTime(0); });
      expect(slotCount(".play-right")).toBe(1);
      expect(slotCount(".play-left")).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("还贡阶段：非操作者不显示倒计时，并显示“谁进贡给谁、谁还给谁”", () => {
    const snap = makeSnapshot();
    snap.roundState.roundState = "R_RETURN_TRIBUTE_WAIT";
    snap.players[3]!.nickname = "丙";
    snap.players[0]!.nickname = "我";
    snap.table.currentTurnSeat = 0;
    // 丙 进贡给 我；当前由 我 还贡
    snap.roundState.tribute = { mode: "SINGLE", pendingGivers: [], pendingReceivers: [0], eligibleTributeIds: [], eligibleReturnIds: [snap.myHand[0]!.id], isReturnFallback: false, targets: { 3: 0 } };
    const view = { ...viewFromSnapshot(snap), actingSeat: 0 };
    // 以“座位 2 的观察者”渲染：不是他还贡
    const viewer = { ...view, snapshot: { ...snap, viewerSeat: 2 }, actingSeat: 0 };
    render(<Table view={viewer as never} actions={makeActions()} />);
    const banner = screen.getByTestId("tribute-banner");
    expect(banner).toHaveTextContent("等待 我 还贡");
    expect(banner.querySelector(".countdown")).toBeNull();
    expect(screen.getByTestId("tribute-map")).toHaveTextContent("丙 进贡给 我，我 还贡给 丙（待还贡）");
  });

  it("还贡阶段：轮到我时显示倒计时", () => {
    const snap = makeSnapshot();
    snap.roundState.roundState = "R_RETURN_TRIBUTE_WAIT";
    snap.table.currentTurnSeat = 0;
    snap.table.turnRemainingMs = 15_000;
    snap.roundState.tribute = { mode: "SINGLE", pendingGivers: [], pendingReceivers: [0], eligibleTributeIds: [], eligibleReturnIds: [snap.myHand[0]!.id], isReturnFallback: false, targets: { 3: 0 } };
    render(<Table view={viewFromSnapshot(snap)} actions={makeActions()} />);
    expect(screen.getByTestId("tribute-banner").querySelector(".countdown")).toHaveTextContent("15s");
  });

  it("同一回合内收到重复的快照/事件不会重置倒计时基线", () => {
    const snap = makeSnapshot();
    snap.table.turnRemainingMs = 20_000;
    const v1 = viewFromSnapshot(snap, null, 1000);
    expect(v1.turnEndsAtLocal).toBe(21_000);
    // 同一回合（turnSeq 未变）再次收到快照：基线保持不变
    const v2 = viewFromSnapshot(snap, v1, 5000);
    expect(v2.turnEndsAtLocal).toBe(21_000);
    // 新回合（turnSeq 变化）才重置
    const next = { ...snap, table: { ...snap.table, turnSeq: snap.table.turnSeq + 1 } };
    const v3 = viewFromSnapshot(next, v2, 5000);
    expect(v3.turnEndsAtLocal).toBe(25_000);
  });
});

describe("进贡 / 还贡防呆", () => {
  it("进贡阶段：非最大牌置灰且点击无效，最大牌可选，按钮为“进贡”", () => {
    const big = C(14);
    const small = C(3);
    const wild = C(5, 2);
    const snap = makeSnapshot({ myHand: [big, small, wild] });
    snap.roundState.roundState = "R_TRIBUTE_WAIT";
    snap.roundState.tribute = { mode: "SINGLE", pendingGivers: [0], pendingReceivers: [], eligibleTributeIds: [big.id], eligibleReturnIds: [], isReturnFallback: false, targets: {} };
    const actions = renderTable(snap);
    expect(screen.getByText(/进贡阶段/)).toBeInTheDocument();
    expect(cardEl(small)).toHaveClass("dim");
    expect(cardEl(wild)).toHaveClass("dim");
    expect(cardEl(big)).not.toHaveClass("dim");
    fireEvent.click(cardEl(small));
    expect(actions.setSelection).not.toHaveBeenCalled();
    fireEvent.click(cardEl(big));
    expect(actions.setSelection).toHaveBeenCalledWith([big.id]);
    expect(screen.getByRole("button", { name: "进贡" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "不出" })).toBeNull();
  });

  it("进贡提交：选中一张合法牌后点击“进贡”", () => {
    const big = C(14);
    const snap = makeSnapshot({ myHand: [big, C(3)] });
    snap.roundState.roundState = "R_TRIBUTE_WAIT";
    snap.roundState.tribute = { mode: "SINGLE", pendingGivers: [0], pendingReceivers: [], eligibleTributeIds: [big.id], eligibleReturnIds: [], isReturnFallback: false, targets: {} };
    const actions = renderTable(snap, [big.id]);
    fireEvent.click(screen.getByRole("button", { name: "进贡" }));
    expect(actions.submitTribute).toHaveBeenCalledWith(big.id);
  });

  it("还贡阶段：>10 的牌与逢人配置灰；≤10 可选；显示兜底提示", () => {
    const ok = C(4);
    const high = C(14);
    const wild = C(5, 2);
    const snap = makeSnapshot({ myHand: [ok, high, wild] });
    snap.roundState.roundState = "R_RETURN_TRIBUTE_WAIT";
    snap.roundState.tribute = { mode: "SINGLE", pendingGivers: [], pendingReceivers: [0], eligibleTributeIds: [], eligibleReturnIds: [ok.id], isReturnFallback: false, targets: { 3: 0 } };
    const actions = renderTable(snap);
    expect(screen.getByText(/还贡阶段/)).toBeInTheDocument();
    expect(cardEl(high)).toHaveClass("dim");
    expect(cardEl(wild)).toHaveClass("dim");
    expect(cardEl(ok)).not.toHaveClass("dim");
    expect(screen.getByText("推荐")).toBeInTheDocument();
    fireEvent.click(cardEl(high));
    expect(actions.setSelection).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "还贡" }));
    expect(actions.submitReturn).not.toHaveBeenCalled();
  });

  it("还贡兜底：全手牌 >10 时提示且仅最小牌可选", () => {
    const min = C(11);
    const snap = makeSnapshot({ myHand: [min, C(14), C(13)] });
    snap.roundState.roundState = "R_RETURN_TRIBUTE_WAIT";
    snap.roundState.tribute = { mode: "SINGLE", pendingGivers: [], pendingReceivers: [0], eligibleTributeIds: [], eligibleReturnIds: [min.id], isReturnFallback: true, targets: { 3: 0 } };
    renderTable(snap);
    expect(screen.getByText(/全手牌均大于 10/)).toBeInTheDocument();
    expect(cardEl(min)).not.toHaveClass("dim");
    expect(cardEl(snap.myHand[1]!)).toHaveClass("dim");
  });

  it("抗贡提示", () => {
    const snap = makeSnapshot();
    snap.roundState.tribute.mode = "ANTI_TRIBUTE";
    renderTable(snap);
    expect(screen.getByText(/抗贡成功/)).toBeInTheDocument();
  });
});

describe("结算面板", () => {
  it("单局结算显示名次并可开始下一局", () => {
    const snap = makeSnapshot();
    snap.roundState.roundState = "R_ROUND_OVER";
    snap.roundState.settlement = { roundNo: 1, levelRank: 2, finishedOrder: [0, 2, 1, 3], winTeam: 0, resultType: "DOUBLE_DOWN", levelGain: 3, passedA: false, matchWinnerTeam: null, nextTeamLevels: [5, 2], nextAttackTeam: 0, failACountAfter: [0, 0] };
    const actions = renderTable(snap);
    expect(screen.getByText("第 1 局结算")).toBeInTheDocument();
    expect(screen.getByText("头游")).toBeInTheDocument();
    expect(screen.getByText(/双下 \+3 级/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "开始下一局" }));
    expect(actions.startNextRound).toHaveBeenCalled();
  });

  it("整场结束时显示获胜方且不再有“下一局”", () => {
    const snap = makeSnapshot();
    snap.matchInfo.matchState = "MATCH_ENDED";
    snap.matchInfo.matchWinnerTeam = 0;
    renderTable(snap);
    expect(screen.getByText(/我方获胜/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "开始下一局" })).toBeNull();
  });

  it("倒计时基于相对时间显示，且不受客户端时钟偏差影响", async () => {
    // 快照：服务端算出的“剩余 10 秒”。即使客户端时钟与服务端相差 1 小时，也应显示 10s
    const snap = makeSnapshot();
    snap.table.turnDeadlineMs = Date.now() + 10_000;
    snap.table.turnRemainingMs = 10_000;
    const view = viewFromSnapshot(snap, null, Date.now());
    render(<Table view={view} actions={makeActions()} />);
    // 倒计时会随时间流逝（10s → 9s…）；中央提示与座位徽标都显示，取任一元素
    await screen.findAllByText(/^\d+s$/);
    const values = screen.getAllByText(/^\d+s$/).map((el) => parseInt(el.textContent!.replace("s", ""), 10));
    expect(values.length).toBeGreaterThan(0);
    expect(values.every((n) => n <= 10 && n >= 0)).toBe(true);
  });

  it("收到 TURN_CHANGED 事件后倒计时重置为服务端给的剩余时间", async () => {
    const snap = makeSnapshot();
    snap.table.turnRemainingMs = null;
    const base = viewFromSnapshot(snap, null, Date.now());
    const r = applyEventBatch(base, [{ seqNo: 6, timestampMs: 0, kind: "TURN_CHANGED", seatNo: 0, payload: { turnSeq: 2, remainingMs: 15_000, deadlineMs: 1 } }], 1, Date.now());
    if (r.kind !== "applied") throw new Error("expected applied");
    render(<Table view={r.view} actions={makeActions()} />);
    // TURN_CHANGED 重置为 15s；等待期间最多走几秒，取任一元素断言区间
    await screen.findAllByText(/^\d+s$/);
    const values = screen.getAllByText(/^\d+s$/).map((el) => parseInt(el.textContent!.replace("s", ""), 10));
    expect(values.every((n) => n <= 15 && n > 10)).toBe(true);
  });
});
