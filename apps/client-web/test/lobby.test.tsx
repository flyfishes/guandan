import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Lobby } from "../src/pages/Lobby.js";
import type { RoomStateDto } from "@guandan/protocol";
import { GameClient } from "../src/network/game-client.js";

function makeRoom(owner: string): RoomStateDto {
  const seat = (n: number): RoomStateDto["seats"][number] => ({ seatNo: n, userId: null, nickname: null, isBot: false, isReady: false, isOnline: false, platform: "WEB" });
  return {
    roomId: "RM_1",
    roomCode: "123456",
    ownerUserId: owner,
    roomKind: "FRIEND",
    ruleConfig: { passAFailLimit: 3, turnTimeoutMs: 30_000, tributeTimeoutMs: 15_000 },
    seats: [{ ...seat(0), userId: owner, nickname: "我", isOnline: true }, seat(1), seat(2), seat(3)],
    status: "WAITING",
    matchId: null,
  };
}

/** 基于真实 GameClient（不连网）的测试替身：只覆盖大厅用到的方法 */
function makeClient(startBehaviour: "ok" | "reject" | "autostart" = "ok") {
  let room = makeRoom("u1");
  const client = new GameClient({ gcUrl: "ws://x", playUrl: "ws://x", getToken: () => null, setToken: () => {} });
  client.userId = "u1";
  client.nickname = "我";
  vi.spyOn(client, "queryStats").mockResolvedValue({ payload: { ok: true, stats: null } } as never);
  vi.spyOn(client, "createRoom").mockImplementation(async () => ({ msgType: "GC_ROOM_STATE_SYNC", payload: (room = makeRoom("u1")) } as never));
  const autoStart = startBehaviour === "autostart";
  vi.spyOn(client, "addBot").mockImplementation(async (seatNo: number, difficulty: string) => {
    room = { ...room, seats: room.seats.map((s) => (s.seatNo === seatNo ? { ...s, isBot: true, userId: `bot_${seatNo}`, nickname: "电脑", botDifficulty: difficulty as never, isReady: true } : s)) };
    if (autoStart && room.seats.every((s) => s.userId)) room = { ...room, status: "PLAYING" };
    return { msgType: "GC_ROOM_STATE_SYNC", payload: room } as never;
  });
  vi.spyOn(client, "removeBot").mockImplementation(async (seatNo: number) => {
    room = { ...room, seats: room.seats.map((s) => (s.seatNo === seatNo ? { seatNo, userId: null, nickname: null, isBot: false, isReady: false, isOnline: false, platform: "WEB" } : s)) };
    return { msgType: "GC_ROOM_STATE_SYNC", payload: room } as never;
  });
  vi.spyOn(client, "startRoom").mockImplementation(async () => {
    const filled = room.seats.filter((s) => s.userId).length;
    if (startBehaviour === "reject" || filled < 4) return { msgType: "SYS_ERROR_NOTIFY", payload: { code: "START_FAILED", reason: "需要 4 名玩家（可在空位添加电脑）" } } as never;
    return { msgType: "GC_MATCH_FOUND_NOTIFY", payload: { hostMode: "SERVER" } } as never;
  });
  vi.spyOn(client, "setReady").mockResolvedValue({ msgType: "GC_ROOM_STATE_SYNC", payload: room } as never);
  vi.spyOn(client, "leaveRoom").mockResolvedValue({ payload: { left: true } } as never);
  return { client, getRoom: () => room };
}

describe("大厅：好友房流程（回归：添加电脑后开始对局）", () => {
  it("创建房间后依次在 3 个空位添加电脑，每次添加后房间状态立即刷新", async () => {
    const { client } = makeClient();
    render(<Lobby client={client} connected onEnterTable={() => {}} onError={() => {}} onShowReplays={() => {}} onOpenAccount={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "创建好友房" }));
    await screen.findByTestId("room-code");
    // 3 个空位各有“添加电脑”下拉框
    expect(screen.getAllByRole("combobox")).toHaveLength(3);

    const difficulties = ["EASY", "MEDIUM", "MASTER"] as const;
    for (let i = 0; i < 3; i++) {
      const selects = screen.getAllByRole("combobox");
      expect(selects).toHaveLength(3 - i);
      fireEvent.change(selects[0]!, { target: { value: difficulties[i] } });
      // 添加成功后该座位显示为电脑，且下拉框减少一个（最后一个电脑添加后不再有下拉框）
      await waitFor(() => expect(screen.queryAllByRole("combobox")).toHaveLength(2 - i));
    }
    expect(screen.getAllByText(/^🤖/)).toHaveLength(3);
    expect(client.addBot).toHaveBeenCalledTimes(3);
    expect(client.addBot).toHaveBeenNthCalledWith(1, 1, "EASY");
    expect(client.addBot).toHaveBeenNthCalledWith(3, 3, "MASTER");
  });

  it("1 真人 + 3 电脑时“开始对局”可点击，点击后进入牌桌", async () => {
    const { client } = makeClient("ok");
    const onEnter = vi.fn();
    const onError = vi.fn();
    render(<Lobby client={client} connected onEnterTable={onEnter} onError={onError} onShowReplays={() => {}} onOpenAccount={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "创建好友房" }));
    await screen.findByTestId("room-code");
    for (let i = 0; i < 3; i++) {
      fireEvent.change(screen.getAllByRole("combobox")[0]!, { target: { value: ["EASY", "MEDIUM", "MASTER"][i] } });
      await waitFor(() => expect(screen.queryAllByRole("combobox")).toHaveLength(2 - i));
    }
    const start = screen.getByRole("button", { name: "开始对局" }) as HTMLButtonElement;
    expect(start.disabled).toBe(false);
    fireEvent.click(start);
    await waitFor(() => expect(client.startRoom).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onEnter).toHaveBeenCalled());
    expect(onError).not.toHaveBeenCalled();
  });

  it("人数不足时服务端拒绝开局，页面提示原因且停留在房间", async () => {
    const { client } = makeClient("reject");
    const onEnter = vi.fn();
    const onError = vi.fn();
    render(<Lobby client={client} connected onEnterTable={onEnter} onError={onError} onShowReplays={() => {}} onOpenAccount={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "创建好友房" }));
    await screen.findByTestId("room-code");
    fireEvent.click(screen.getByRole("button", { name: "开始对局" }));
    await waitFor(() => expect(onError).toHaveBeenCalledWith("需要 4 名玩家（可在空位添加电脑）"));
    expect(onEnter).not.toHaveBeenCalled();
    expect(screen.getByTestId("room-code")).toBeInTheDocument();
  });

  it("房主可移除已添加的电脑，空位恢复可选", async () => {
    const { client } = makeClient();
    render(<Lobby client={client} connected onEnterTable={() => {}} onError={() => {}} onShowReplays={() => {}} onOpenAccount={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "创建好友房" }));
    await screen.findByTestId("room-code");
    fireEvent.change(screen.getAllByRole("combobox")[0]!, { target: { value: "EASY" } });
    await waitFor(() => expect(screen.getAllByRole("combobox")).toHaveLength(2));
    fireEvent.click(screen.getByRole("button", { name: "移除" }));
    await waitFor(() => expect(screen.getAllByRole("combobox")).toHaveLength(3));
  });

  it("局规显示：出牌/进还贡时限", async () => {
    const { client } = makeClient();
    render(<Lobby client={client} connected onEnterTable={() => {}} onError={() => {}} onShowReplays={() => {}} onOpenAccount={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "创建好友房" }));
    const panel = (await screen.findByTestId("room-code")).closest(".card-panel") as HTMLElement;
    expect(within(panel).getByText(/出牌 30s/)).toBeInTheDocument();
    expect(within(panel).getByText(/进还贡 15s/)).toBeInTheDocument();
  });

  it("房间面板说明自动开局规则", async () => {
    const { client } = makeClient();
    render(<Lobby client={client} connected onEnterTable={() => {}} onError={() => {}} onShowReplays={() => {}} onOpenAccount={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "创建好友房" }));
    expect(await screen.findByTestId("auto-start-hint")).toHaveTextContent("自动开局");
  });

  it("加满 4 席后服务端自动开局：房间状态变为对局中", async () => {
    const { client } = makeClient("autostart");
    render(<Lobby client={client} connected onEnterTable={() => {}} onError={() => {}} onShowReplays={() => {}} onOpenAccount={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "创建好友房" }));
    await screen.findByTestId("room-code");
    for (let i = 0; i < 3; i++) {
      fireEvent.change(screen.getAllByRole("combobox")[0]!, { target: { value: ["EASY", "MEDIUM", "MASTER"][i] } });
      await waitFor(() => expect(screen.queryAllByRole("combobox")).toHaveLength(2 - i));
    }
    // 自动开局：客户端无需主动调用 startRoom，服务端在加满 4 席后自行开局
    expect(client.startRoom).not.toHaveBeenCalled();
    expect(screen.getAllByText(/^🤖/)).toHaveLength(3);
  });

  it("房主座位显示“房主”而不是“未准备”（房主无需准备即可开始）", async () => {
    const { client } = makeClient();
    render(<Lobby client={client} connected onEnterTable={() => {}} onError={() => {}} onShowReplays={() => {}} onOpenAccount={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "创建好友房" }));
    await screen.findByTestId("room-code");
    expect(screen.getByText("房主")).toBeInTheDocument();
    expect(screen.queryByText("未准备")).toBeNull();
  });

  it("点击开始后按钮进入“正在进入牌桌…”过渡态，不会重复提交", async () => {
    const { client } = makeClient("ok");
    let resolveStart!: (v: unknown) => void;
    vi.spyOn(client, "startRoom").mockReturnValue(new Promise((r) => (resolveStart = r)) as never);
    render(<Lobby client={client} connected onEnterTable={() => {}} onError={() => {}} onShowReplays={() => {}} onOpenAccount={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "创建好友房" }));
    await screen.findByTestId("room-code");
    for (let i = 0; i < 3; i++) {
      fireEvent.change(screen.getAllByRole("combobox")[0]!, { target: { value: ["EASY", "MEDIUM", "MASTER"][i] } });
      await waitFor(() => expect(screen.queryAllByRole("combobox")).toHaveLength(2 - i));
    }
    fireEvent.click(screen.getByRole("button", { name: "开始对局" }));
    // 服务端尚未响应时仍是“开始对局”（busy 禁用），不会重复提交
    await waitFor(() => expect(client.startRoom).toHaveBeenCalledTimes(1));
    expect((screen.getByRole("button", { name: "开始对局" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "开始对局" }));
    expect(client.startRoom).toHaveBeenCalledTimes(1);
    // 服务端接受后进入过渡态
    resolveStart({ msgType: "GC_MATCH_FOUND_NOTIFY", payload: { hostMode: "SERVER" } });
    const btn = (await screen.findByRole("button", { name: "正在进入牌桌…" })) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    fireEvent.click(btn);
    expect(client.startRoom).toHaveBeenCalledTimes(1);
  });

  it("对局服务不可达时给出明确的超时提示，而不是无响应", async () => {
    const { client } = makeClient("ok");
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const onError = vi.fn();
      render(<Lobby client={client} connected onEnterTable={() => {}} onError={onError} onShowReplays={() => {}} onOpenAccount={() => {}} />);
      fireEvent.click(screen.getByRole("button", { name: "创建好友房" }));
      await screen.findByTestId("room-code");
      for (let i = 0; i < 3; i++) {
        fireEvent.change(screen.getAllByRole("combobox")[0]!, { target: { value: ["EASY", "MEDIUM", "MASTER"][i] } });
        await waitFor(() => expect(screen.queryAllByRole("combobox")).toHaveLength(2 - i));
      }
      fireEvent.click(screen.getByRole("button", { name: "开始对局" }));
      await screen.findByRole("button", { name: "正在进入牌桌…" });
      await waitFor(() => expect(onError).toHaveBeenCalledWith(expect.stringContaining("进入牌桌超时")), { timeout: 15_000 });
      expect(screen.getByRole("button", { name: "开始对局" })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  }, 20_000);
});

