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
    epoch: 1,
    lastSeqNo: 5,
    viewerSeat: 0,
    matchInfo: { matchId: "m", roomId: "r", roomKind: "FRIEND", epoch: 1, roundNo: 1, teamLevels: [2, 2], attackTeam: null, failACount: [0, 0], levelRank: 5, matchState: "MATCH_ACTIVE", matchWinnerTeam: null },
    roundState: { roundState: "R_PLAYING", finishedOrder: [], settlement: null, tribute: { mode: "NONE", pendingGivers: [], pendingReceivers: [], eligibleTributeIds: [], eligibleReturnIds: [], isReturnFallback: false, targets: {} } },
    myHand: hand,
    players: [0, 1, 2, 3].map((s) => ({ seatNo: s, userId: `u${s}`, nickname: `玩家${s}`, team: (s % 2) as 0 | 1, isBot: s !== 0, botDifficulty: s !== 0 ? "MEDIUM" : undefined, isHostage: false, isOnline: true, remainingCount: 27, finishedRank: null })),
    table: { currentTurnSeat: 0, turnSeq: 1, turnDeadlineMs: null, turnRemainingMs: null, lastTrickWinnerSeat: null, lastTrickPattern: null, lastPlayed: null, passedSeats: [] },
    ruleConfig: { passAFailLimit: 3, turnTimeoutMs: 30000, tributeTimeoutMs: 15000 },
    ...over,
  };
}

describe("牌桌布局（DECISIONS I64）", () => {
  it("zone-top 内只有三个座位：左（上家）· 中（对家）· 右（下家），对家在中央列", () => {
    const snap = makeSnapshot({});
    const actions = {
      playCards: () => {}, pass: () => {}, submitTribute: () => {}, submitReturn: () => {}, toggleHostage: () => {}, startNextRound: () => {}, requestHint: () => {}, setSelection: () => {},
    };
    render(<Table view={viewFromSnapshot(snap)} actions={actions} />);
    const zoneTop = document.querySelector(".zone-top")!;
    // 上区应包含座位 3（左）、2（对家）、1（右），不含我（0）
    const seatsInTop = [...zoneTop.querySelectorAll(".seat")].map((el) => el.getAttribute("data-seat"));
    expect(seatsInTop).toEqual(["3", "2", "1"]);
    // 对家的 DOM 位于中央列内
    const partner = screen.getByTestId("seat-2");
    expect(partner.closest(".center")).not.toBeNull();
    // 左右两翼在 side 容器内
    expect(screen.getByTestId("seat-3").closest(".side-left")).not.toBeNull();
    expect(screen.getByTestId("seat-1").closest(".side-right")).not.toBeNull();
  });
});
