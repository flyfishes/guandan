import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { Table } from "../src/table/Table.js";
import { viewFromSnapshot } from "../src/table/view-reducer.js";
import type { ViewSnapshot, CardDto } from "@guandan/protocol";

let id = 0;
const C = (rank: number, suit = 3): CardDto => ({ id: id++, suit: suit as CardDto["suit"], rank, weight: rank, isWild: false });
function makeSnapshot(over: Partial<ViewSnapshot> = {}): ViewSnapshot {
  const hand = over.myHand ?? [C(3), C(4), C(5)];
  return {
    epoch: 1, lastSeqNo: 5, viewerSeat: 0,
    matchInfo: { matchId: "m", roomId: "r", roomKind: "FRIEND", epoch: 1, roundNo: 1, teamLevels: [2, 2], attackTeam: null, failACount: [0, 0], levelRank: 5, matchState: "MATCH_ACTIVE", matchWinnerTeam: null },
    roundState: { roundState: "R_PLAYING", finishedOrder: [], settlement: null, tribute: { mode: "NONE", pendingGivers: [], pendingReceivers: [], eligibleTributeIds: [], eligibleReturnIds: [], isReturnFallback: false, targets: {} } },
    myHand: hand,
    players: [0, 1, 2, 3].map((s) => ({ seatNo: s, userId: `u${s}`, nickname: `玩家${s}`, team: (s % 2) as 0 | 1, isBot: s !== 0, botDifficulty: s !== 0 ? "MEDIUM" : undefined, isHostage: false, isOnline: true, remainingCount: 27, finishedRank: null })),
    table: { currentTurnSeat: 0, turnSeq: 1, turnDeadlineMs: null, turnRemainingMs: null, lastTrickWinnerSeat: null, lastTrickPattern: null, lastPlayed: null, passedSeats: [] },
    ruleConfig: { passAFailLimit: 3, turnTimeoutMs: 30000, tributeTimeoutMs: 15000 },
    ...over,
  };
}
const actions = { playCards: () => {}, pass: () => {}, submitTribute: () => {}, submitReturn: () => {}, toggleHostage: () => {}, startNextRound: () => {}, requestHint: () => {}, setSelection: () => {} };

describe("本机提示条居中（DECISIONS I67）", () => {
  it("preview 在 me-bar 三段网格的中列（左侧=座位、右侧=按钮组）", () => {
    render(<Table view={viewFromSnapshot(makeSnapshot())} actions={actions} />);
    const bar = document.querySelector(".me-bar")!;
    // 三段网格：座位（居中，与对家行上下对称）| 提示条（独立中列）| 按钮组
    const cols = [...bar.children].map((el) => el.className.split(" ")[0]);
    expect(cols).toEqual(["seat", "preview", "controls"]);
    // 三列网格由 CSS 生效（1fr auto 1fr）；jsdom 不解析样式，这里仅固化 DOM 顺序
    // 提示条在第二列（中列）
    const preview = screen.getByTestId("action-preview");
    expect(preview.previousElementSibling?.classList.contains("seat")).toBe(true);
    expect(preview.nextElementSibling?.classList.contains("controls")).toBe(true);
  });
});
