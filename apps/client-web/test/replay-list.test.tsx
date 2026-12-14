import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ReplayList } from "../src/pages/ReplayList.js";
import type { ReplayRecordDto } from "@guandan/protocol";
import { GameClient } from "../src/network/game-client.js";

function record(): ReplayRecordDto {
  const card = (id: number, suit: number, rank: number) => ({ id, suit: suit as 0 | 1 | 2 | 3 | 4, rank, weight: rank, isWild: false });
  return {
    replayCode: "AB23CD",
    matchId: "MT_1",
    roomKind: "FRIEND",
    finishedAt: new Date("2026-12-14T12:00:00").getTime(),
    winnerTeam: 0,
    teamLevels: [5, 3],
    players: [
      { userId: "u_me", nickname: "我", seatNo: 0, team: 0, isBot: false },
      { userId: "b1", nickname: "电脑1", seatNo: 1, team: 1, isBot: true },
      { userId: "b2", nickname: "电脑2", seatNo: 2, team: 0, isBot: true },
      { userId: "b3", nickname: "电脑3", seatNo: 3, team: 1, isBot: true },
    ],
    seed: 1,
    rounds: [
      { roundNo: 1, levelRank: 2, finishedOrder: [0, 2, 1, 3], winTeam: 0, resultType: "DOUBLE_DOWN", levelGain: 3, passedA: false },
    ],
    actions: [
      { roundNo: 1, seq: 1, type: "PLAY", seatNo: 0, cardIds: [1, 2], cards: [card(1, 3, 7), card(2, 1, 7)], patternType: "PAIR" },
      { roundNo: 1, seq: 2, type: "PASS", seatNo: 1, cardIds: [] },
      { roundNo: 1, seq: 3, type: "PLAY", seatNo: 2, cardIds: [3], cards: [card(3, 2, 14)], patternType: "SINGLE" },
    ],
  };
}

function makeClient(replays: ReplayRecordDto[]) {
  const c = new GameClient({ gcUrl: "ws://x", playUrl: "ws://x", getToken: () => null, setToken: () => {} });
  c.userId = "u_me";
  vi.spyOn(c, "listMyReplays").mockResolvedValue({ payload: { ok: true, replays } } as never);
  return c;
}

describe("对局记录（DECISIONS I54）", () => {
  it("列出我最近的对局并显示胜负、局数、回放码", async () => {
    render(<ReplayList client={makeClient([record()])} onBack={() => {}} />);
    expect(await screen.findByText(/对局记录（1）/)).toBeInTheDocument();
    expect(screen.getByText(/共 1 局/)).toBeInTheDocument();
    expect(screen.getByText(/回放码 AB23CD/)).toBeInTheDocument();
    expect(screen.getByText("胜")).toBeInTheDocument();
  });

  it("展开对局可查看出牌明细：含玩家名、动作、牌面与牌型；不出不显示牌", async () => {
    render(<ReplayList client={makeClient([record()])} onBack={() => {}} />);
    const head = await screen.findByRole("button", { name: /回放码 AB23CD/ });
    fireEvent.click(head);
    // 再展开“第 1 局”查看明细
    fireEvent.click(await screen.findByRole("button", { name: /第 1 局/ }));
    await waitFor(() => expect(document.querySelector(".replay-actions")).not.toBeNull());
    const items = screen.getAllByText("出牌");
    expect(items.length).toBe(2);
    expect(screen.getByText("不出")).toBeInTheDocument();
    // 牌面已渲染：♠7 ♣7 + ♥A
    expect(screen.getByTitle("♠7")).toBeInTheDocument();
    expect(screen.getByTitle("♣7")).toBeInTheDocument();
    expect(screen.getByTitle("♥A")).toBeInTheDocument();
    expect(screen.getAllByText("对子")).toHaveLength(1);
    expect(screen.getAllByText("单张")).toHaveLength(1);
    // 牌面已渲染：♠7 ♣7 + ♥A
    expect(screen.getByTitle("♠7")).toBeInTheDocument();
    expect(screen.getByTitle("♣7")).toBeInTheDocument();
    expect(screen.getByTitle("♥A")).toBeInTheDocument();
    expect(screen.getAllByText("对子")).toHaveLength(1);
    expect(screen.getAllByText("单张")).toHaveLength(1);
  });

  it("空列表给出引导文案", async () => {
    render(<ReplayList client={makeClient([])} onBack={() => {}} />);
    expect(await screen.findByText(/暂无已结束的对局/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "返回大厅" })).toBeEnabled();
  });

  it("胜利标识只标到我参与的胜方", async () => {
    const rec = record();
    rec.winnerTeam = 1;
    render(<ReplayList client={makeClient([rec])} onBack={() => {}} />);
    await screen.findByText(/对局记录/);
    expect(screen.getByText("负")).toBeInTheDocument();
  });
});
