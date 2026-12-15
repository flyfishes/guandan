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
  it("第四行结构：me-side（本机信息+提示条）+ hand（牌面，右上叠加操作图标）（DECISIONS I71）", () => {
    render(<Table view={viewFromSnapshot(makeSnapshot())} actions={actions} />);
    const zone = document.querySelector(".zone-me")!;
    const parts = [...zone.children].map((el) => el.className.split(" ")[0]);
    expect(parts).toEqual(["me-side", "hand"]);
    const preview = screen.getByTestId("action-preview");
    expect(preview.closest(".me-side")).not.toBeNull();
    // 本机头像/昵称已移到状态栏（DECISIONS I72）：me-side 不再包含座位卡
    expect(document.querySelector(".me-side")!.querySelectorAll(".seat").length).toBe(0);
    // 操作按钮叠加在牌面右上（hand-actions）
    expect(screen.getByTestId("controls").closest(".hand")).not.toBeNull();
  });
});
