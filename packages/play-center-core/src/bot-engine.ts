/**
 * AI 模拟玩家（Bot）决策引擎。对应 doc/Algorithm.md 第四节。
 * 三档难度：
 *  - EASY  ：有牌即跟，优先出小牌，不配合队友
 *  - MEDIUM：不顶队友（队友出大牌时顺牌），控制炸弹使用
 *  - MASTER：在 MEDIUM 基础上增加记牌器、送牌与残局冲刺
 */
import type { Card, HandPattern, MatchContext, PatternType } from "./types.js";
import { evaluateHand, getTypePriority, isBomb } from "./evaluator.js";
import { enumerateLegalMoves, rankHints, type RankedMove } from "./moves.js";
import { getEligibleReturnCards, getEligibleTributeCards } from "./tribute.js";

export interface BotDecision {
  isPass: boolean;
  cardIds: number[];
}

// ---------------- 手牌估值 ----------------

/**
 * 手牌估值：炸弹越多、控制牌越多、轮次越少、孤立单张越少越好。
 * Score = 100 × N_bomb + 35 × N_control − 12 × N_turns − 5 × N_isolated_singles
 */
export function evaluateHandScore(hand: readonly Card[], levelRank: number): number {
  const groups = decomposeHand(hand, levelRank);
  let bombs = 0;
  let control = 0;
  let singles = 0;
  for (const g of groups) {
    if (isBomb(g.type as PatternType)) bombs += 1;
    if (g.type === "SINGLE") {
      if (g.mainWeight >= 15) control += 1;
      else singles += 1;
    }
  }
  // 级牌也算控制牌
  for (const c of hand) if (c.weight >= 15 && c.suit !== 4) control += 0.5;
  return 100 * bombs + 35 * control - 12 * groups.length - 5 * singles;
}

export interface DecomposedGroup {
  type: string;
  mainWeight: number;
  cards: Card[];
}

/**
 * 贪心手牌拆解（用于估值与领牌选择）：
 * 1. 提取天王炸与 4 张以上炸弹
 * 2. 提取同花顺
 * 3. 贪心提取钢板、三连对、顺子
 * 4. 剩余合并为三带二、三张、对子、单张
 */
export function decomposeHand(hand: readonly Card[], levelRank: number): DecomposedGroup[] {
  const rest = [...hand].sort((a, b) => b.weight - a.weight || a.id - b.id);
  const groups: DecomposedGroup[] = [];
  const wilds = rest.filter((c) => c.isWild);
  const normals = rest.filter((c) => !c.isWild);

  // 天王炸
  const big = normals.filter((c) => c.rank === 16);
  const small = normals.filter((c) => c.rank === 15);
  if (big.length >= 2 && small.length >= 2) {
    groups.push({ type: "KING_BOMB", mainWeight: 999, cards: [...big.slice(0, 2), ...small.slice(0, 2)] });
    removeCards(normals, [...big.slice(0, 2), ...small.slice(0, 2)]);
  }

  // 逢人配优先凑炸弹
  let wildLeft = [...wilds];
  const byRank = new Map<number, Card[]>();
  for (const c of normals) {
    if (c.suit === 4) continue;
    const arr = byRank.get(c.rank) ?? [];
    arr.push(c);
    byRank.set(c.rank, arr);
  }
  const rankEntries = [...byRank.entries()].sort((a, b) => b[1].length - a[1].length || b[0] - a[0]);
  for (const [, bucket] of rankEntries) {
    if (bucket.length >= 4) {
      const take = Math.min(bucket.length, 10);
      groups.push({ type: bucket.length >= 8 ? "BOMB_8_PLUS" : `BOMB_${take}`, mainWeight: bucket[0]!.weight, cards: bucket.slice(0, take) });
      removeCards(normals, bucket.slice(0, take));
    } else if (bucket.length === 3 && wildLeft.length > 0) {
      const cards = [...bucket, wildLeft[0]!];
      wildLeft = wildLeft.slice(1);
      groups.push({ type: "BOMB_4", mainWeight: bucket[0]!.weight, cards });
      removeCards(normals, bucket);
    }
  }

  // 同花顺（仅在剩余牌中贪心提取一次）
  const sf = extractStraightFlush(normals, wildLeft, levelRank);
  if (sf) {
    groups.push(sf.group);
    removeCards(normals, sf.usedNormals);
    wildLeft = wildLeft.filter((c) => !sf.usedWilds.some((w) => w.id === c.id));
  }

  // 钢板 / 三连对 / 顺子
  for (const win of STEEL_PLATE_SEQS_LOCAL) {
    const got = tryTakeSeq(normals, wildLeft, win, 3);
    if (got) {
      groups.push(got.group);
      removeCards(normals, got.usedNormals);
      wildLeft = wildLeft.filter((c) => !got.usedWilds.some((w) => w.id === c.id));
    }
  }
  for (const win of TRIPLE_PAIR_SEQS_LOCAL) {
    const got = tryTakeSeq(normals, wildLeft, win, 2);
    if (got) {
      groups.push(got.group);
      removeCards(normals, got.usedNormals);
      wildLeft = wildLeft.filter((c) => !got.usedWilds.some((w) => w.id === c.id));
    }
  }
  for (const win of STRAIGHT_SEQS_LOCAL) {
    const got = tryTakeSeq(normals, wildLeft, win, 1);
    if (got) {
      groups.push(got.group);
      removeCards(normals, got.usedNormals);
      wildLeft = wildLeft.filter((c) => !got.usedWilds.some((w) => w.id === c.id));
    }
  }

  // 剩余：三带二 / 三张 / 对子 / 单张
  const remaining = [...normals, ...wildLeft];
  const cnt = new Map<number, Card[]>();
  for (const c of remaining) {
    const k = c.suit === 4 ? c.rank : c.rank;
    const arr = cnt.get(k) ?? [];
    arr.push(c);
    cnt.set(k, arr);
  }
  const triples: Card[][] = [];
  const pairs: Card[][] = [];
  const singles: Card[][] = [];
  for (const [, bucket] of cnt) {
    if (bucket.length >= 3) {
      triples.push(bucket.slice(0, 3));
      if (bucket.length >= 5) pairs.push(bucket.slice(3, 5));
      else for (const c of bucket.slice(3)) singles.push([c]);
    } else if (bucket.length === 2) pairs.push(bucket);
    else singles.push(bucket);
  }
  // 三带二
  while (triples.length > 0 && pairs.length > 0) {
    const t = triples.shift()!;
    const p = pairs.shift()!;
    groups.push({ type: "FULL_HOUSE", mainWeight: t[0]!.weight, cards: [...t, ...p] });
  }
  for (const t of triples) groups.push({ type: "TRIPLE", mainWeight: t[0]!.weight, cards: t });
  for (const p of pairs) groups.push({ type: "PAIR", mainWeight: p[0]!.weight, cards: p });
  for (const s of singles) groups.push({ type: "SINGLE", mainWeight: s[0]!.weight, cards: s });

  return groups;
}

function removeCards(pool: Card[], cards: readonly Card[]): void {
  for (const c of cards) {
    const i = pool.findIndex((x) => x.id === c.id);
    if (i >= 0) pool.splice(i, 1);
  }
}

function extractStraightFlush(
  normals: Card[],
  wilds: Card[],
  levelRank: number,
): { group: DecomposedGroup; usedNormals: Card[]; usedWilds: Card[] } | null {
  for (const seq of STRAIGHT_SEQS_LOCAL) {
    for (const suit of [0, 1, 2, 3] as const) {
      const usedNormals: Card[] = [];
      let needWild = 0;
      for (const r of seq) {
        const c = normals.find((x) => x.rank === r && x.suit === suit && !usedNormals.includes(x));
        if (c) usedNormals.push(c);
        else needWild++;
      }
      if (needWild <= wilds.length) {
        const usedWilds = wilds.slice(0, needWild);
        const cards = [...usedNormals, ...usedWilds];
        const pat = evaluateHand(cards, levelRank);
        if (pat.type === "STRAIGHT_FLUSH") return { group: { type: "STRAIGHT_FLUSH", mainWeight: pat.mainWeight, cards }, usedNormals, usedWilds };
      }
    }
  }
  return null;
}

function tryTakeSeq(
  normals: Card[],
  wilds: Card[],
  seq: readonly number[],
  perRank: number,
): { group: DecomposedGroup; usedNormals: Card[]; usedWilds: Card[] } | null {
  const usedNormals: Card[] = [];
  let needWild = 0;
  for (const r of seq) {
    const bucket = normals.filter((x) => x.rank === r && !usedNormals.includes(x));
    const take = Math.min(bucket.length, perRank);
    usedNormals.push(...bucket.slice(0, take));
    needWild += perRank - take;
  }
  if (needWild > wilds.length) return null;
  const usedWilds = wilds.slice(0, needWild);
  const cards = [...usedNormals, ...usedWilds];
  const pat = evaluateHand(cards, 999);
  if (pat.type === "INVALID") return null;
  return { group: { type: pat.type, mainWeight: pat.mainWeight, cards }, usedNormals, usedWilds };
}

const STRAIGHT_SEQS_LOCAL: ReadonlyArray<readonly number[]> = [
  [10, 11, 12, 13, 14], [9, 10, 11, 12, 13], [8, 9, 10, 11, 12], [7, 8, 9, 10, 11], [6, 7, 8, 9, 10],
  [5, 6, 7, 8, 9], [4, 5, 6, 7, 8], [3, 4, 5, 6, 7], [2, 3, 4, 5, 6], [14, 2, 3, 4, 5],
];
const TRIPLE_PAIR_SEQS_LOCAL: ReadonlyArray<readonly number[]> = [
  [12, 13, 14], [11, 12, 13], [10, 11, 12], [9, 10, 11], [8, 9, 10], [7, 8, 9], [6, 7, 8], [5, 6, 7],
  [4, 5, 6], [3, 4, 5], [2, 3, 4], [14, 2, 3],
];
const STEEL_PLATE_SEQS_LOCAL: ReadonlyArray<readonly number[]> = [
  [13, 14], [12, 13], [11, 12], [10, 11], [9, 10], [8, 9], [7, 8], [6, 7], [5, 6], [4, 5], [3, 4], [2, 3], [14, 2],
];

// ---------------- 记牌器（MASTER） ----------------

/**
 * 记牌器：按权重 2..17 统计“我看不到的牌”的数量（扣除已出明牌与自己手牌）。
 */
export function buildUnseenCounter(played: readonly Card[], myHand: readonly Card[], levelRank: number): number[] {
  const total = new Array<number>(18).fill(0);
  // 两副牌各点数张数
  for (let rank = 2; rank <= 14; rank++) {
    const w = rank === levelRank ? 15 : rank;
    total[w]! += 8;
  }
  total[16]! += 2; // 小王
  total[17]! += 2; // 大王
  for (const c of [...played, ...myHand]) total[c.weight]! -= 1;
  return total;
}

// ---------------- 决策入口 ----------------

/** 进贡：从合法最大牌中优先选不破坏炸弹/同花顺的那张 */
export function decideTribute(hand: readonly Card[], levelRank: number): Card {
  const eligible = getEligibleTributeCards(hand);
  if (eligible.length === 1) return eligible[0]!;
  let best = eligible[0]!;
  let bestScore = -Infinity;
  for (const c of eligible) {
    const score = evaluateHandScore(hand.filter((x) => x.id !== c.id), levelRank);
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }
  return best;
}

/** 还贡：在合法牌中选移除后估值下降最少的一张 */
export function decideReturn(hand: readonly Card[], levelRank: number): Card {
  const { cards } = getEligibleReturnCards(hand);
  let best = cards[0]!;
  let bestScore = -Infinity;
  for (const c of cards) {
    const score = evaluateHandScore(hand.filter((x) => x.id !== c.id), levelRank);
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }
  return best;
}

export interface BotPlayContext {
  ctx: MatchContext;
  /** 本局已出的明牌（用于 MASTER 记牌） */
  playedCards: readonly Card[];
  rng: () => number;
}

/** 出牌/过牌决策 */
export function decidePlay(seatNo: number, p: BotPlayContext): BotDecision {
  const { ctx, playedCards, rng } = p;
  const hand = ctx.hands[seatNo] ?? [];
  if (hand.length === 0) return { isPass: true, cardIds: [] };
  const meta = ctx.seatMeta[seatNo]!;
  const myTeam = meta.team;
  const levelRank = ctx.levelRank;

  const winnerSeat = ctx.lastTrickWinnerSeat;
  const isFreeLead = winnerSeat === null || winnerSeat === seatNo;
  const prev = isFreeLead ? null : ctx.lastTrickPattern;

  // 跟牌：队友的大牌不顶
  if (!isFreeLead && winnerSeat !== null && ctx.seatMeta[winnerSeat]!.team === myTeam) {
    const partnerLeft = ctx.hands[winnerSeat]!.length;
    if (meta.botDifficulty === "EASY") {
      if (rng() < 0.5) return { isPass: true, cardIds: [] };
    } else {
      const partnerWeight = ctx.lastTrickPattern?.mainWeight ?? 0;
      if (partnerWeight >= 13 || partnerLeft <= 5 || !isBomb(ctx.lastTrickPattern?.type ?? "INVALID") && partnerWeight >= 11) {
        return { isPass: true, cardIds: [] };
      }
      // 队友出小牌：有顺牌需求时用中等牌接
      const moves = enumerateLegalMoves(hand, prev, levelRank);
      const nonBomb = moves.filter((m) => !m.isBomb);
      if (nonBomb.length === 0) return { isPass: true, cardIds: [] };
      const mid = nonBomb[Math.min(nonBomb.length - 1, Math.floor(nonBomb.length / 2))];
      return { isPass: false, cardIds: mid!.cards.map((c) => c.id) };
    }
  }

  const moves = enumerateLegalMoves(hand, prev, levelRank);
  if (moves.length === 0) return { isPass: true, cardIds: [] };

  // ---------- 跟对手牌 ----------
  if (!isFreeLead && prev) {
    const nonBomb = moves.filter((m) => !m.isBomb);
    const opponentMinCards = Math.min(
      ...Object.values(ctx.seatMeta)
        .filter((m) => m.team !== myTeam)
        .map((m) => ctx.hands[m.seatNo]!.length),
    );
    if (nonBomb.length > 0) {
      // 对手只剩 ≤ 4 张时用大牌压制
      if (meta.botDifficulty !== "EASY" && opponentMinCards <= 4) {
        return { isPass: false, cardIds: nonBomb[nonBomb.length - 1]!.cards.map((c) => c.id) };
      }
      // 智能选择：在能压制的常规牌型里，优先不拆自己已有组合的那一手
      const ranked = rankHints(nonBomb, hand, prev);
      const pick = ranked[0]!;
      // MEDIUM/MASTER：评估拆牌代价，若跟牌会显著破坏手牌则放弃
      if (meta.botDifficulty !== "EASY") {
        const after = hand.filter((c) => !pick.cards.some((x) => x.id === c.id));
        const cost = evaluateHandScore(hand, levelRank) - evaluateHandScore(after, levelRank);
        const before = evaluateHandScore(hand, levelRank);
        if (cost > before * 0.35 && opponentMinCards > 6) return { isPass: true, cardIds: [] };
      }
      return { isPass: false, cardIds: pick.cards.map((c) => c.id) };
    }
    // 只有炸弹能管：满足阈值才炸
    const bomb = moves[0]!;
    const after = hand.filter((c) => !bomb.cards.some((x) => x.id === c.id));
    const canFinishSoon = decomposeHand(after, levelRank).length <= 1;
    const shouldBomb =
      meta.botDifficulty === "EASY"
        ? rng() < 0.5
        : canFinishSoon || opponentMinCards <= 4 || (getTypePriority(prev.type) === 2 && prev.length >= 5);
    if (!shouldBomb) return { isPass: true, cardIds: [] };
    return { isPass: false, cardIds: bomb.cards.map((c) => c.id) };
  }

  // ---------- 自由领牌 ----------
  return leadMove(seatNo, hand, levelRank, meta.botDifficulty, myTeam, ctx, moves, playedCards);
}

function leadMove(
  seatNo: number,
  hand: readonly Card[],
  levelRank: number,
  difficulty: string,
  myTeam: 0 | 1,
  ctx: MatchContext,
  moves: RankedMove[],
  playedCards: readonly Card[],
): BotDecision {
  const groups = decomposeHand(hand, levelRank);

  // 残局冲刺：≤ 2 组即可出完
  if (groups.length <= 2) {
    const sorted = [...groups].sort((a, b) => a.mainWeight - b.mainWeight);
    return { isPass: false, cardIds: sorted[0]!.cards.map((c) => c.id) };
  }

  // MASTER：队友剩牌少时送牌
  if (difficulty === "MASTER") {
    const partner = (seatNo + 2) % 4;
    const partnerLeft = ctx.hands[partner]!.length;
    const partnerActive = !ctx.finishedOrder.includes(partner) && partnerLeft > 0;
    if (partnerActive && partnerLeft <= 3) {
      const partnerLastType = ctx.lastPlayedTypeBySeat?.[partner];
      const wantType = partnerLastType ?? (partnerLeft === 1 ? "SINGLE" : partnerLeft === 2 ? "PAIR" : "TRIPLE");
      const feed = moves.filter((m) => !m.isBomb && m.pattern.type === wantType && m.cards.length <= partnerLeft);
      if (feed.length > 0) return { isPass: false, cardIds: feed[0]!.cards.map((c) => c.id) };
    }
  }

  // 常规领牌：从拆解结果中选权重最低的非炸弹组合；优先出孤立单张/小对
  const nonBombGroups = groups.filter((g) => !isBomb(g.type as PatternType));
  const candidate = nonBombGroups
    .filter((g) => g.type !== "SINGLE" || g.cards.length === 1)
    .sort((a, b) => a.mainWeight - b.mainWeight)[0];
  if (candidate) {
    // 若该组在合法枚举中存在（防止拆解与评估不一致），直接使用；否则退回枚举结果
    const ids = candidate.cards.map((c) => c.id).sort((a, b) => a - b).join(",");
    const found = moves.find((m) => m.cards.map((c) => c.id).sort((x, y) => x - y).join(",") === ids);
    if (found) return { isPass: false, cardIds: found.cards.map((c) => c.id) };
  }

  // 记牌器：大王出完后小王即最大（仅影响心理，不改变逻辑，此处保留接口）
  void buildUnseenCounter(playedCards, hand, levelRank);

  const nonBomb = moves.filter((m) => !m.isBomb);
  const pick = (nonBomb.length > 0 ? nonBomb : moves)[0]!;
  return { isPass: false, cardIds: pick.cards.map((c) => c.id) };
}
