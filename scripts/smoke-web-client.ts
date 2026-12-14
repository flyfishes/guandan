/**
 * 冒烟测试：用真实的 Web 客户端网络层（GameClient）对运行中的服务走一遍
 * 登录 → 创建好友房 → 加 3 个电脑 → 开局 → 出牌 → 提示 → 增量同步。
 *
 * 用法：先启动服务（PORT=3000），再执行 `pnpm --filter @guandan/client-web exec tsx ../scripts/smoke-web-client.ts`
 */
import { GameClient } from "../apps/client-web/src/network/game-client.ts";

async function main(): Promise<void> {
  const port = process.env.PORT ?? "3000";
  let token: string | null = null;
  const client = new GameClient({
    gcUrl: `ws://127.0.0.1:${port}/ws`,
    playUrl: `ws://127.0.0.1:${port}/ws/play`,
    getToken: () => token,
    setToken: (t) => (token = t),
  });
  client.nickname = "冒烟测试";
  const errors: string[] = [];
  let updates = 0;
  let hintOk = false;
  client.subscribe((_v, info) => {
    updates++;
    if (info?.error) errors.push(info.error.code);
  });
  client.onHint = (c) => {
    hintOk = c.length > 0;
  };
  await client.connect();
  console.log("✓ 登录", client.userId, "token 已持久化:", !!token);
  const room = await client.createRoom("FRIEND", { turnTimeoutMs: 10000 });
  const roomDto = room.payload as { roomCode: string; ruleConfig: { turnTimeoutMs: number } };
  console.log("✓ 创建好友房", roomDto.roomCode, "出牌时限", roomDto.ruleConfig.turnTimeoutMs);
  for (const seat of [1, 2, 3]) await client.addBot(seat, seat === 3 ? "MASTER" : "MEDIUM");
  await client.startRoom(0);
  const t0 = Date.now();
  while (!client.view && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 50));
  if (!client.view) throw new Error("未收到快照");
  console.log("✓ 进入牌桌 seat", client.view.snapshot.viewerSeat, "手牌", client.view.snapshot.myHand.length, "Bot", client.view.snapshot.players.filter((p) => p.isBot).length);
  // 首出者随机：等待轮到我再出牌（否则服务端会以 NOT_YOUR_TURN 拒绝）
  const wait = async (p: () => boolean, ms = 40_000): Promise<boolean> => {
    const t = Date.now();
    while (!p() && Date.now() - t < ms) await new Promise((r) => setTimeout(r, 25));
    return p();
  };
  await wait(() => !!client.view && client.view.snapshot.table.currentTurnSeat === client.view.snapshot.viewerSeat && client.view.snapshot.roundState.roundState === "R_PLAYING" && client.view.snapshot.matchInfo.matchState === "MATCH_ACTIVE");
  const handBefore = client.view.snapshot.myHand.length;
  const card = client.view.snapshot.myHand[0]!;
  client.setSelection([card.id]);
  client.playCards([card.id]);
  const t1 = Date.now();
  while (client.view.snapshot.myHand.length >= handBefore && Date.now() - t1 < 5000) await new Promise((r) => setTimeout(r, 20));
  if (client.view.snapshot.myHand.length >= handBefore) throw new Error("出牌未生效");
  console.log(`✓ 出牌成功，手牌 ${handBefore} → ${client.view.snapshot.myHand.length}`);
  client.requestHint();
  await new Promise((r) => setTimeout(r, 800));
  console.log(hintOk ? "✓ 提示返回候选" : "✗ 提示无返回");
  await new Promise((r) => setTimeout(r, 3000));
  console.log("✓ 增量同步 appliedSeqNo", client.view.appliedSeqNo, "各家剩牌", client.view.snapshot.players.map((p) => p.remainingCount).join("/"), "视图更新", updates, "次");
  if (errors.length) throw new Error(`收到错误: ${errors.join(",")}`);
  console.log("✓ 无错误");
  client.dispose();
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error("✗", e instanceof Error ? e.message : e);
    process.exit(1);
  });
