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
  it("五行布局：对家独占一行；左右玩家夹中央出牌区；本机在最下（DECISIONS I66）", () => {
    const snap = makeSnapshot({});
    const actions = {
      playCards: () => {}, pass: () => {}, submitTribute: () => {}, submitReturn: () => {}, toggleHostage: () => {}, startNextRound: () => {}, requestHint: () => {}, setSelection: () => {},
    };
    render(<Table view={viewFromSnapshot(snap)} actions={actions} />);
    // ① 对家独立一行（zone-partner），行内只有他一个人
    const partnerZone = document.querySelector(".zone-partner")!;
    const partnerSeats = [...partnerZone.querySelectorAll(".seat")].map((el) => el.getAttribute("data-seat"));
    expect(partnerSeats).toEqual(["2"]);
    // ② 第三行：左（3）· 出牌区 · 右（1）
    const middleZone = document.querySelector(".zone-middle")!;
    const middleSeats = [...middleZone.querySelectorAll(".seat")].map((el) => el.getAttribute("data-seat"));
    expect(middleSeats).toEqual(["3", "1"]);
    expect(screen.getByTestId("seat-3").closest(".side-left")).not.toBeNull();
    expect(screen.getByTestId("seat-1").closest(".side-right")).not.toBeNull();
    // ③ 本机座位卡已移到状态栏（DECISIONS I72）：zone-me 不再包含任何座位卡
    const meZone = document.querySelector(".zone-me")!;
    expect(meZone.querySelectorAll(".seat").length).toBe(0);
    // ④ 网格行序：DOM 顺序 = partner → middle → me
    const zones = [...document.querySelector(".table")!.children].map((el) => [...el.classList].find((c) => c.startsWith("zone-")));
    expect(zones).toEqual(["zone-partner", "zone-middle", "zone-me"]);
  });
});

import { Avatar } from "../src/table/Avatar.js";

describe("状态栏本机标识（DECISIONS I72）", () => {
  it("Avatar 组件按 seed 稳定渲染", () => {
    const { container } = render(<Avatar seed={3} />);
    expect(container.querySelector(".avatar")).not.toBeNull();
  });
});
