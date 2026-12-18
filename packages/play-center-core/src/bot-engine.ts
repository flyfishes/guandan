/**
 * AI 模拟玩家（Bot）决策引擎。对应 doc/Algorithm.md 第四节。
 * 三档难度：
 *  - EASY  ：有牌即跟，优先出小牌，不配合队友（保留随机性）
 *  - MEDIUM：不顶队友、队友剩牌少时送牌、上下家剩牌决策表、炸弹控制
 *  - MASTER：在 MEDIUM 基础上使用记牌器（绝对大单判断）与更精细的残局判断
 *
 * 决策输入统一为 BotObservation（公开信息 + 自己手牌，DECISIONS I88）。
 */
import type { Card, HandPattern, MatchContext, PatternType } from "./types.js";
import { evaluateHand, getTypePriority, isBomb } from "./evaluator.js";
import { enumerateLegalMoves, type RankedMove } from "./moves.js";
import { getEligibleReturnCards, getEligibleTributeCards } from "./tribute.js";
import { observeForBot, type BotObservation } from "./bot-observation.js";
import { evaluateSituation, type Situation } from "./bot-situation.js";
import { DEFAULT_BOT_PARAMS, resolveBotParams, type BotParams } from "./bot-params.js";
export { observeForBot } from "./bot-observation.js";
export type { BotObservation, BotSeatView } from "./bot-observation.js";
export { evaluateSituation, buildUnseenCounter } from "./bot-situation.js";
export type { Situation, GamePhase } from "./bot-situation.js";
export { DEFAULT_BOT_PARAMS, BOT_DIFFICULTY_PARAMS, resolveBotParams, validateBotParams } from "./bot-params.js";
export type { BotParams } from "./bot-params.js";

export interface BotDecision {
  isPass: boolean;
  cardIds: number[];
}

// ---------------- 手牌估值 ----------------

/**
 * 手牌估值：炸弹越多、控制牌越多、轮次越少、孤立单张越少越好。
 * Score = 100 × N_bomb + 35 × N_control − 12 × N_turns − 5 × N_isolated_singles
 */
export function evaluateHandScore(
  hand: readonly Card[],
  levelRank: number,
  params: BotParams = DEFAULT_BOT_PARAMS,
): number {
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
  return (
    params.handBombValue * bombs +
    params.handControlValue * control -
    params.handTurnCost * groups.length -
    params.handIsolatedSingleCost * singles
  );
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


// ---------------- 进还贡 ----------------

/** 进贡：从合法最大牌中优先选不破坏炸弹/同花顺的那张 */
export function decideTribute(hand: readonly Card[], levelRank: number, params: BotParams = DEFAULT_BOT_PARAMS): Card {
  const eligible = getEligibleTributeCards(hand);
  if (eligible.length === 1) return eligible[0]!;
  let best = eligible[0]!;
  let bestScore = -Infinity;
  for (const c of eligible) {
    const score = evaluateHandScore(hand.filter((x) => x.id !== c.id), levelRank, params);
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }
  return best;
}

/** 还贡：在合法牌中选移除后估值下降最少的一张 */
export function decideReturn(hand: readonly Card[], levelRank: number, params: BotParams = DEFAULT_BOT_PARAMS): Card {
  const { cards } = getEligibleReturnCards(hand);
  let best = cards[0]!;
  let bestScore = -Infinity;
  for (const c of cards) {
    const score = evaluateHandScore(hand.filter((x) => x.id !== c.id), levelRank, params);
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }
  return best;
}

// ---------------- 出牌/过牌决策 ----------------

export interface BotPlayContext {
  ctx: MatchContext;
  /** 本局已出的明牌（保持旧调用兼容；实际从 ctx.playedCards 读取） */
  playedCards?: readonly Card[];
  rng: () => number;
  /** 可选：直接提供观察对象（测试专用，验证只依赖公开信息） */
  observation?: BotObservation;
  /** 可选：覆盖该次决策的启发式参数（离线调参/对弈场使用） */
  params?: Partial<BotParams>;
}

function removeCardsFrom(hand: readonly Card[], cards: readonly Card[]): Card[] {
  const ids = new Set(cards.map((c) => c.id));
  return hand.filter((c) => !ids.has(c.id));
}

function toDecision(move: { cards: readonly Card[] }): BotDecision {
  return { isPass: false, cardIds: move.cards.map((c) => c.id) };
}

const PASS_DECISION: BotDecision = { isPass: true, cardIds: [] };

function byMainWeightAsc(a: RankedMove, b: RankedMove): number {
  return a.pattern.mainWeight - b.pattern.mainWeight || a.cards.length - b.cards.length;
}

function byMainWeightDesc(a: RankedMove, b: RankedMove): number {
  return b.pattern.mainWeight - a.pattern.mainWeight || a.cards.length - b.cards.length;
}

/** 与拆解结果对应的合法候选（牌 id 集合相同） */
function matchGroupMove(group: DecomposedGroup, moves: readonly RankedMove[]): RankedMove | null {
  const key = (cards: readonly Card[]): string =>
    cards
      .map((c) => c.id)
      .sort((a, b) => a - b)
      .join(",");
  const want = key(group.cards);
  return moves.find((m) => key(m.cards) === want) ?? null;
}

/** 同 (牌型, 权重, 张数) 的候选只保留一个代表（优先不含逢人配的变体） */
function dedupeMoves(moves: readonly RankedMove[]): RankedMove[] {
  const best = new Map<string, RankedMove>();
  for (const m of moves) {
    const key = `${m.pattern.type}:${m.pattern.mainWeight}:${m.pattern.length}`;
    const wilds = m.cards.filter((c) => c.isWild).length;
    const prev = best.get(key);
    if (!prev) {
      best.set(key, m);
    } else {
      const prevWilds = prev.cards.filter((c) => c.isWild).length;
      if (wilds < prevWilds) best.set(key, m);
    }
  }
  return [...best.values()];
}

/** 炸弹：优先等级低、张数少、权重小的 */
function pickSmallestBomb(bombs: readonly RankedMove[]): RankedMove {
  return [...bombs].sort(
    (a, b) =>
      getTypePriority(a.pattern.type) - getTypePriority(b.pattern.type) ||
      a.pattern.length - b.pattern.length ||
      a.pattern.mainWeight - b.pattern.mainWeight,
  )[0]!;
}

/**
 * MASTER 记牌器：该单张/对子/三张是否无法被更大的同牌型压住
 * （需要检查所有更高权重：是否存在足够的未见牌组成更大的同类牌型）。
 */
function isUnbeatableType(sit: Situation, move: RankedMove): boolean {
  const need = move.pattern.type === "SINGLE" ? 1 : move.pattern.type === "PAIR" ? 2 : move.pattern.type === "TRIPLE" ? 3 : 0;
  if (need === 0) return false;
  for (let w = move.pattern.mainWeight + 1; w <= 17; w++) {
    if ((sit.unseen[w] ?? 0) >= need) return false;
  }
  return true;
}

/**
 * 对手剩牌少时，领牌应规避的牌型（避免对手一手走完）：
 *  - 对手剩 1 张 → 不出单张（否则对方可直接接单走掉）
 *  - 对手剩 2 张 → 不出对子
 *  - 对手剩 3 张 → 不出三张
 * 上下家都按同一规则检查（两者都是对手）。
 */
function dangerousTypes(sit: Situation): Set<string> {
  const types = new Set<string>();
  for (const remaining of [sit.nextRemaining, sit.prevRemaining]) {
    if (remaining === 1) types.add("SINGLE");
    else if (remaining === 2) types.add("PAIR");
    else if (remaining === 3) types.add("TRIPLE");
  }
  return types;
}

/** 给队友送牌时优先尝试的牌型（按队友剩牌数与最近出牌信号） */
function feedTypes(obs: BotObservation, sit: Situation, params: BotParams): string[] {
  if (sit.partnerFinished || sit.partnerRemaining <= 0 || sit.partnerRemaining > params.partnerFeedMaxRemaining) {
    return [];
  }
  const partner = obs.seats.find((s) => s.seatNo === sit.partnerSeat);
  const n = sit.partnerRemaining;
  if (n === 1) return ["SINGLE"];
  const pref: string[] = [];
  if (partner?.lastPlayedType) pref.push(partner.lastPlayedType);
  if (n === 2) pref.push("PAIR", "SINGLE");
  else pref.push("TRIPLE", "PAIR", "SINGLE");
  // 去重
  return [...new Set(pref)];
}

/** 领牌送队友：选能出的最小同牌型（不能拆炸弹） */
function pickFeedMove(
  obs: BotObservation,
  sit: Situation,
  moves: readonly RankedMove[],
  params: BotParams,
): RankedMove | null {
  for (const type of feedTypes(obs, sit, params)) {
    const candidates = moves.filter(
      (m) => !m.isBomb && m.pattern.type === type && m.cards.length <= sit.partnerRemaining,
    );
    if (candidates.length > 0) {
      return [...candidates].sort(byMainWeightAsc)[0]!;
    }
  }
  return null;
}

/**
 * 跟队友的牌：
 *  - 队友用炸弹拿牌权 / 队友出的牌很大（≥Q）/ 队友剩 ≤4 张 → 不顶，过牌；
 *  - 队友出小牌且跟牌后手牌结构不变差时，可顺牌（用最合适的非炸弹接）。
 */
function followPartner(
  obs: BotObservation,
  sit: Situation,
  moves: readonly RankedMove[],
  rng: () => number,
  params: BotParams,
): BotDecision {
  const prev = obs.lastTrickPattern!;
  if (obs.difficulty === "EASY") {
    if (rng() < params.easyPartnerPassProbability) return PASS_DECISION;
    const unique = dedupeMoves(moves);
    const nonBomb = unique.filter((m) => !m.isBomb);
    return toDecision([...(nonBomb.length > 0 ? nonBomb : unique)].sort(byMainWeightAsc)[0]!);
  }

  if (
    isBomb(prev.type) ||
    prev.mainWeight >= params.partnerPassMainWeight ||
    sit.partnerRemaining <= params.partnerPassRemaining
  ) {
    return PASS_DECISION;
  }

  const before = evaluateHandScore(obs.hand, obs.levelRank, params);
  let best: { move: RankedMove; delta: number } | null = null;
  for (const m of dedupeMoves(moves)) {
    if (m.isBomb) continue;
    const after = removeCardsFrom(obs.hand, m.cards);
    const delta = evaluateHandScore(after, obs.levelRank, params) - before;
    if (delta < params.partnerFollowMinDelta) continue; // 拆牌/损失结构就不接
    if (
      !best ||
      delta > best.delta ||
      (delta === best.delta && m.pattern.mainWeight < best.move.pattern.mainWeight)
    ) {
      best = { move: m, delta };
    }
  }
  return best ? toDecision(best.move) : PASS_DECISION;
}

/** 炸弹使用判断（防乱炸） */
function shouldBomb(
  obs: BotObservation,
  sit: Situation,
  prev: HandPattern,
  bombs: readonly RankedMove[],
  rng: () => number,
  params: BotParams,
): boolean {
  if (obs.difficulty === "EASY") return rng() < params.easyBombProbability;
  // 炸完后自己只剩 ≤1 组 → 可收尾
  for (const b of bombs) {
    const after = removeCardsFrom(obs.hand, b.cards);
    if (decomposeHand(after, obs.levelRank).length <= params.bombFinishGroups) return true;
  }
  // 对手剩 ≤4 张：必须阻止其走掉
  if (sit.opponentMinRemaining <= params.bombOpponentRemaining) return true;
  // 对手打出长牌型（顺子/钢板/三连对/三带二），队友可能接不住
  if (getTypePriority(prev.type) === 2 && prev.length >= params.bombLongPatternMinLength) return true;
  // MASTER：若无更大单张/对子可压且炸弹等级低，可谨慎使用一次…（保守：默认不炸，保留给收尾）
  return false;
}

/**
 * 跟对手的牌：
 *  - 对手剩 ≤2 张：紧急，用最大非炸弹压制；无则炸弹；
 *  - 常规：按“跟牌后手牌结构变化 - 高牌消耗”选最优非炸弹；
 *  - 结构损失过大（不紧迫）则过牌；必要时用炸弹（见 shouldBomb）。
 */
function followOpponent(
  obs: BotObservation,
  sit: Situation,
  moves: readonly RankedMove[],
  rng: () => number,
  params: BotParams,
): BotDecision {
  const prev = obs.lastTrickPattern!;
  const uniqueMoves = dedupeMoves(moves);
  const nonBomb = uniqueMoves.filter((m) => !m.isBomb);
  const bombs = uniqueMoves.filter((m) => m.isBomb);
  const difficulty = obs.difficulty;

  if (difficulty === "EASY") {
    if (nonBomb.length > 0) return toDecision([...nonBomb].sort(byMainWeightAsc)[0]!);
    if (bombs.length > 0 && rng() < params.easyBombProbability) return toDecision(pickSmallestBomb(bombs));
    return PASS_DECISION;
  }

  const emergency = sit.opponentMinRemaining <= params.emergencyRemaining;
  const pressure = sit.opponentMinRemaining <= params.pressureRemaining;

  if (emergency) {
    if (nonBomb.length > 0) return toDecision([...nonBomb].sort(byMainWeightDesc)[0]!);
    if (bombs.length > 0) return toDecision(pickSmallestBomb(bombs));
    return PASS_DECISION;
  }

  const before = evaluateHandScore(obs.hand, obs.levelRank, params);
  let best: { move: RankedMove; delta: number; score: number } | null = null;
  for (const m of nonBomb) {
    const after = removeCardsFrom(obs.hand, m.cards);
    const delta = evaluateHandScore(after, obs.levelRank, params) - before;
    // 保留大牌：消耗权重越高越扣分；压力下反过来优先大牌压制
    const score =
      delta -
      m.pattern.mainWeight * params.followWeightCost +
      (pressure ? m.pattern.mainWeight * params.pressureWeightBonus : 0);
    if (!best || score > best.score) best = { move: m, delta, score };
  }

  if (best && (pressure || best.delta >= params.passDeltaLimit)) {
    return toDecision(best.move);
  }

  // 非炸弹都不划算（或没有非炸弹）：符合条件才炸
  if (bombs.length > 0 && shouldBomb(obs, sit, prev, bombs, rng, params)) {
    return toDecision(pickSmallestBomb(bombs));
  }
  return PASS_DECISION;
}

/** 领牌（自由出牌） */
function leadDecision(
  obs: BotObservation,
  sit: Situation,
  groups: readonly DecomposedGroup[],
  moves: readonly RankedMove[],
  params: BotParams,
): BotDecision {
  const hand = obs.hand;
  const levelRank = obs.levelRank;
  const difficulty = obs.difficulty;

  // EASY：只看手牌，不做局面判断与配合
  if (difficulty === "EASY") {
    if (groups.length <= params.endgameGroups) {
      const smallest = [...groups].sort((a, b) => a.mainWeight - b.mainWeight)[0]!;
      const m = matchGroupMove(smallest, moves);
      if (m) return toDecision(m);
    }
    const nonBombGroups = groups
      .filter((g) => !isBomb(g.type as PatternType))
      .sort((a, b) => a.mainWeight - b.mainWeight);
    for (const g of nonBombGroups) {
      const m = matchGroupMove(g, moves);
      if (m) return toDecision(m);
    }
    const nonBomb = moves.filter((m) => !m.isBomb);
    return toDecision((nonBomb.length > 0 ? nonBomb : moves)[0]!);
  }

  // 残局冲刺：拆解后 ≤ 2 组
  if (groups.length <= params.endgameGroups) {
    if (difficulty === "MASTER" && groups.length === params.endgameGroups) {
      // MASTER 记牌器：若其中一组是“场上无人能压”的绝对安全牌组，
      // 先出它以保证牌权，再出最后一组直接走完；否则仍先出小牌。
      for (const g of groups) {
        const gm = matchGroupMove(g, moves);
        if (gm && isUnbeatableType(sit, gm)) return toDecision(gm);
      }
    }
    const smallest = [...groups].sort((a, b) => a.mainWeight - b.mainWeight)[0]!;
    const m = matchGroupMove(smallest, moves);
    if (m) return toDecision(m);
  }

  // 与对家配合：队友剩 1~3 张且比对手更接近走完 → 送队友需要的牌型（MEDIUM/MASTER）
  if (
    !sit.partnerFinished &&
    sit.partnerRemaining > 0 &&
    sit.partnerRemaining <= params.partnerFeedMaxRemaining &&
    sit.partnerRemaining < sit.opponentMinRemaining
  ) {
    const feed = pickFeedMove(obs, sit, moves, params);
    if (feed) return toDecision(feed);
  }

  // 候选 = 拆解出的完整牌组（少量、且不拆牌）；若分组在合法枚举里找不到（逢人配等）则跳过。
  const groupMoves: RankedMove[] = [];
  const seen = new Set<string>();
  for (const g of groups) {
    const m = matchGroupMove(g, moves);
    if (!m) continue;
    const key = m.cards.map((c) => c.id).sort((a, b) => a - b).join(",");
    if (seen.has(key)) continue;
    seen.add(key);
    groupMoves.push(m);
  }
  const base: readonly RankedMove[] = groupMoves.length > 0 ? groupMoves : dedupeMoves(moves);

  // 上下家剩牌卡位：规避“对手可能一手走完”的牌型
  const avoid = dangerousTypes(sit);
  const isAvoided = (m: RankedMove): boolean => {
    if (!avoid.has(m.pattern.type)) return false;
    // MASTER：用记牌器确认该牌型无法被更大的同类压住时，可安全出（不会让报单/报双对手走掉）
    if (difficulty === "MASTER" && isUnbeatableType(sit, m)) return false;
    return true;
  };
  let candidates: readonly RankedMove[] = base.filter((m) => !isAvoided(m));
  if (candidates.length === 0) {
    // 全被规避：若对手报单导致只能出单张，被迫出最大的单张（最难被接走）
    const singles = base.filter((m) => m.pattern.type === "SINGLE");
    if (singles.length > 0 && singles.length === base.length) {
      return toDecision([...singles].sort((a, b) => b.pattern.mainWeight - a.pattern.mainWeight)[0]!);
    }
    candidates = base;
  }

  const feedPref = feedTypes(obs, sit, params)[0];
  const before = evaluateHandScore(hand, levelRank, params);
  let best: { move: RankedMove; score: number } | null = null;
  for (const m of candidates) {
    const after = removeCardsFrom(hand, m.cards);
    let score = evaluateHandScore(after, levelRank, params) - before;
    if (m.isBomb) score -= params.bombLeadPenalty;
    // 尽量出小牌、保留大牌（MASTER 更重视保留大牌）
    score -= m.pattern.mainWeight * params.leadWeightCost;
    if (isAvoided(m)) {
      // 被迫出危险牌型：单张尽量出大的（更难被接走），其它牌型仍偏好小牌
      if (m.pattern.type === "SINGLE") score += m.pattern.mainWeight * params.avoidSingleWeightBonus;
      score -= params.avoidPenalty;
    }
    // 队友送牌：队友需要的牌型加分（即使先送牌规则未触发，也让同型牌优先）
    if (feedPref && m.pattern.type === feedPref && !m.isBomb && m.cards.length <= sit.partnerRemaining) {
      score += params.feedBonus;
    }
    // 对家已头游：我方目标是二游 → 尽快走牌，倾向一次多出
    if (sit.partnerRank === 1) score += m.cards.length * params.partnerHeadLengthBonus;
    if (!best || score > best.score) best = { move: m, score };
  }
  return best ? toDecision(best.move) : PASS_DECISION;
}

/** 出牌/过牌决策（兼容旧入口，内部先抽取公开信息观察对象） */
export function decidePlay(seatNo: number, p: BotPlayContext): BotDecision {
  const obs = p.observation ?? observeForBot(p.ctx, seatNo);
  return decidePlayFromObservation(obs, p.rng, p.params);
}

/**
 * 纯函数决策入口：只接收 BotObservation（公开信息 + 自己手牌）与随机源。
 * 供引擎调用与防作弊测试使用——不读取任何对手手牌内容。
 */
export function decidePlayFromObservation(
  obs: BotObservation,
  rng: () => number,
  overrides?: Partial<BotParams>,
): BotDecision {
  const hand = obs.hand;
  if (hand.length === 0) return PASS_DECISION;
  const params = resolveBotParams(obs.difficulty, overrides);
  const sit = evaluateSituation(obs);
  const levelRank = obs.levelRank;
  const prev = obs.lastTrickPattern;

  // 自由领牌
  if (sit.isFreeLead || !prev) {
    const moves = enumerateLegalMoves(hand, null, levelRank);
    if (moves.length === 0) return PASS_DECISION;
    const whole = moves.find((m) => m.cards.length === hand.length);
    if (whole) return toDecision(whole);
    return leadDecision(obs, sit, decomposeHand(hand, levelRank), moves, params);
  }

  const moves = enumerateLegalMoves(hand, prev, levelRank);
  if (moves.length === 0) return PASS_DECISION;

  // 能一手走完就直接出（任何难度）
  const whole = moves.find((m) => m.cards.length === hand.length);
  if (whole) return toDecision(whole);

  if (sit.followingPartner) return followPartner(obs, sit, moves, rng, params);
  if (sit.followingOpponent) return followOpponent(obs, sit, moves, rng, params);
  return PASS_DECISION;
}
