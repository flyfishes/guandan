/**
 * 跨平台掼蛋 Play Center 核心引擎参考实现（TypeScript）
 *
 * 包含：发牌、逢人配牌型识别与压制校验、进贡/抗贡/还贡（含全大牌兜底）、接风、
 *       双下提前结束、过 A 结算、超时处理、AI 托管、串行事件状态机。
 *
 * 设计约定（与 doc/playCenter-State-machine.md 一致）：
 *  - 本引擎只在 Host（Server Host / Client Host / 单机离线）上运行，是全局唯一权威。
 *  - Peer 端不运行本引擎，只渲染脱敏视图并发送操作请求。
 *  - seqNo  ：对外广播的对局事件序号（纪元内单调递增），只用于同步。
 *  - turnSeq：轮次序号，每次轮到新的座位 +1，用于拒绝迟到的操作请求。
 *  - 内部派生事件（Bot 代打、超时代打）不额外占用 seqNo，只由对外事件占用。
 *  - 所有操作请求都必须由调用方携带“连接绑定的座位号”，引擎校验 seatNo 与 turnSeq。
 *
 * 本文件为参考实现，省略了网络传输、计时器与加密留存等外围逻辑。
 */

// ==================== 1. 基础类型定义 ====================

export type Suit = 0 | 1 | 2 | 3 | 4; // 0:♦ 1:♣ 2:♥ 3:♠ 4:王

export interface Card {
  id: number;
  suit: Suit;
  rank: number;     // 2..13(2..K), 14(A), 15(小王), 16(大王)
  weight: number;   // 当前级牌逻辑权重: 2..14 普通, 15 级牌, 16 小王, 17 大王
  isWild: boolean;  // 是否为当前级别红桃“逢人配”
}

export type PatternType =
  | "INVALID"
  | "SINGLE"
  | "PAIR"
  | "TRIPLE"
  | "FULL_HOUSE"
  | "STRAIGHT"
  | "TRIPLE_PAIR"
  | "STEEL_PLATE"
  | "BOMB_4"
  | "BOMB_5"
  | "STRAIGHT_FLUSH"
  | "BOMB_6"
  | "BOMB_7"
  | "BOMB_8_PLUS"
  | "KING_BOMB";

export interface HandPattern {
  type: PatternType;
  mainWeight: number;
  length: number;
  cards: Card[];
}

export type MatchState = "MATCH_IDLE" | "MATCH_ACTIVE" | "MATCH_MIGRATING" | "MATCH_ENDED";

export type RoundState =
  | "R_INIT"
  | "R_DEALING"
  | "R_TRIBUTE_CHECK"
  | "R_TRIBUTE_WAIT"
  | "R_RETURN_TRIBUTE_WAIT"
  | "R_PLAYING"
  | "R_ROUND_SETTLING"
  | "R_ROUND_OVER";

export type BotDifficulty = "EASY" | "MEDIUM" | "MASTER";

export interface SeatMeta {
  seatNo: number;
  userId: string;
  team: 0 | 1; // 0: 座位 0 & 2; 1: 座位 1 & 3
  isBot: boolean;
  botDifficulty: BotDifficulty;
  isHostage: boolean;
  timeoutCount: number;
}

export interface TributeTask {
  fromSeat: number;
  toSeat: number | null;
  tributedCard: Card | null;
  returnedCard: Card | null;
  eligibleTributeIds: number[];
}

export interface RoundSettlement {
  roundNo: number;
  levelRank: number;
  finishedOrder: number[];
  winTeam: 0 | 1;
  resultType: "DOUBLE_DOWN" | "SINGLE_DOWN" | "LAST_PLACE_WIN";
  levelGain: number;
  passedA: boolean;
  matchWinnerTeam: 0 | 1 | null;
  nextTeamLevels: [number, number];
  nextAttackTeam: 0 | 1;
}

export interface GameEvent {
  seqNo: number;
  kind:
    | "ROUND_STARTED"
    | "TRIBUTE_REQUIRED"
    | "TRIBUTE_SUBMITTED"
    | "RETURN_REQUIRED"
    | "RETURN_SUBMITTED"
    | "PLAYED"
    | "PASSED"
    | "TURN_CHANGED"
    | "JIEFENG"
    | "HOSTAGE_CHANGED"
    | "ROUND_SETTLED"
    | "MATCH_ENDED"
    | "REJECTED";
  seatNo?: number;
  payload?: unknown;
}

export interface MatchContext {
  matchId: string;
  roomId: string;
  epoch: number;
  seqNo: number;
  roundNo: number;
  teamLevels: [number, number];
  attackTeam: 0 | 1 | null;
  failACount: [number, number];
  matchState: MatchState;
  roundState: RoundState;
  levelRank: number;
  hands: Record<number, Card[]>;
  finishedOrder: number[];
  currentTurnSeat: number;
  turnSeq: number;
  lastTrickWinnerSeat: number | null;
  lastTrickPattern: HandPattern | null;
  consecutivePasses: number;
  tributeMode: "NONE" | "SINGLE" | "DOUBLE" | "ANTI_TRIBUTE";
  tributeTasks: TributeTask[];
  seatMeta: Record<number, SeatMeta>;
  lastSettlement: RoundSettlement | null;
  matchWinnerTeam: 0 | 1 | null;
  logs: string[];
}

export interface RuleConfig {
  passAFailLimit: number | null;
  turnTimeoutMs: number;
  tributeTimeoutMs: number;
  autoHostageTimeoutCount: number;
}

export const DEFAULT_RULE_CONFIG: RuleConfig = {
  passAFailLimit: 3,
  turnTimeoutMs: 30000,
  tributeTimeoutMs: 15000,
  autoHostageTimeoutCount: 2,
};

export type MatchEvent =
  | { type: "EVT_START_MATCH"; firstLeaderSeat: number }
  | { type: "EVT_START_NEXT_ROUND" }
  | { type: "EVT_SUBMIT_TRIBUTE"; seatNo: number; cardId: number }
  | { type: "EVT_SUBMIT_RETURN_TRIBUTE"; seatNo: number; cardId: number }
  | { type: "EVT_PLAY_CARDS"; seatNo: number; cardIds: number[]; turnSeq: number }
  | { type: "EVT_PASS_TURN"; seatNo: number; turnSeq: number }
  | { type: "EVT_TURN_TIMEOUT"; seatNo: number; turnSeq: number }
  | { type: "EVT_BOT_STEP"; seatNo?: number }
  | { type: "EVT_TOGGLE_HOSTAGE"; seatNo: number; enable: boolean }
  | { type: "EVT_HOST_LOST" }
  | { type: "EVT_MIGRATE_OK"; snapshot: MatchContext };

export interface DispatchResult {
  ok: boolean;
  error?: string;
  events: GameEvent[];
}

// ==================== 2. 牌库、权重与牌型算法 ====================

export function calcCardWeight(rank: number, levelRank: number): number {
  if (rank === 16) return 17;
  if (rank === 15) return 16;
  if (rank === levelRank) return 15;
  return rank;
}

export function createDeck(levelRank: number, doShuffle = true, seed?: number): Card[] {
  const deck: Card[] = [];
  let id = 0;
  for (let copy = 0; copy < 2; copy++) {
    for (let rank = 2; rank <= 14; rank++) {
      for (let suit = 0; suit <= 3; suit++) {
        deck.push({
          id: id++,
          suit: suit as Suit,
          rank,
          weight: calcCardWeight(rank, levelRank),
          isWild: suit === 2 && rank === levelRank,
        });
      }
    }
    deck.push({ id: id++, suit: 4, rank: 15, weight: calcCardWeight(15, levelRank), isWild: false });
    deck.push({ id: id++, suit: 4, rank: 16, weight: calcCardWeight(16, levelRank), isWild: false });
  }
  if (doShuffle) {
    let s = seed ?? Date.now();
    const rand = () => {
      s = (s * 1664525 + 1013904223) % 4294967296;
      return s / 4294967296;
    };
    for (let i = deck.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [deck[i], deck[j]] = [deck[j], deck[i]];
    }
  }
  return deck;
}

function getBombPatternType(count: number): PatternType {
  if (count >= 8) return "BOMB_8_PLUS";
  if (count === 7) return "BOMB_7";
  if (count === 6) return "BOMB_6";
  if (count === 5) return "BOMB_5";
  return "BOMB_4";
}

export function getTypePriority(type: PatternType): number {
  switch (type) {
    case "KING_BOMB":
      return 9;
    case "BOMB_8_PLUS":
      return 8;
    case "BOMB_7":
      return 7;
    case "BOMB_6":
      return 6;
    case "STRAIGHT_FLUSH":
      return 5;
    case "BOMB_5":
      return 4;
    case "BOMB_4":
      return 3;
    case "SINGLE":
    case "PAIR":
    case "TRIPLE":
    case "FULL_HOUSE":
    case "STRAIGHT":
    case "TRIPLE_PAIR":
    case "STEEL_PLATE":
      return 2;
    default:
      return 0;
  }
}

function countBy<T>(items: T[], key: (item: T) => number): Map<number, number> {
  const map = new Map<number, number>();
  for (const item of items) {
    const k = key(item);
    map.set(k, (map.get(k) ?? 0) + 1);
  }
  return map;
}

const STRAIGHT_WINDOWS: Array<{ seq: number[]; maxPoint: number }> = [
  { seq: [10, 11, 12, 13, 14], maxPoint: 14 },
  { seq: [9, 10, 11, 12, 13], maxPoint: 13 },
  { seq: [8, 9, 10, 11, 12], maxPoint: 12 },
  { seq: [7, 8, 9, 10, 11], maxPoint: 11 },
  { seq: [6, 7, 8, 9, 10], maxPoint: 10 },
  { seq: [5, 6, 7, 8, 9], maxPoint: 9 },
  { seq: [4, 5, 6, 7, 8], maxPoint: 8 },
  { seq: [3, 4, 5, 6, 7], maxPoint: 7 },
  { seq: [2, 3, 4, 5, 6], maxPoint: 6 },
  { seq: [14, 2, 3, 4, 5], maxPoint: 5 },
];

function matchStraight(normals: Card[], wildCount: number): { ok: boolean; maxPoint: number } {
  const ranks = normals.map((c) => c.rank);
  if (new Set(ranks).size !== ranks.length) return { ok: false, maxPoint: 0 };
  for (const w of STRAIGHT_WINDOWS) {
    const allIn = ranks.every((r) => w.seq.includes(r));
    if (allIn && ranks.length + wildCount === 5) return { ok: true, maxPoint: w.maxPoint };
  }
  return { ok: false, maxPoint: 0 };
}

function matchFullHouse(normals: Card[], wildCount: number, levelRank: number): { ok: boolean; tripleWeight: number } {
  const counts = countBy(normals, (c) => c.rank);
  const ranks = Array.from(counts.keys());
  if (ranks.length > 2) return { ok: false, tripleWeight: 0 };
  for (const cnt of counts.values()) if (cnt > 3) return { ok: false, tripleWeight: 0 };

  let best = -1;
  for (const tripleRank of ranks) {
    const pairRank = ranks.find((r) => r !== tripleRank) ?? null;
    const needTriple = Math.max(0, 3 - (counts.get(tripleRank) ?? 0));
    const needPair = pairRank === null ? 2 : Math.max(0, 2 - (counts.get(pairRank) ?? 0));
    if (needTriple + needPair === wildCount) {
      const w = calcCardWeight(tripleRank, levelRank);
      if (w > best) best = w;
    }
  }
  return best >= 0 ? { ok: true, tripleWeight: best } : { ok: false, tripleWeight: 0 };
}

const TRIPLE_PAIR_WINDOWS: Array<{ seq: number[]; maxPoint: number }> = [
  { seq: [12, 13, 14], maxPoint: 14 },
  { seq: [11, 12, 13], maxPoint: 13 },
  { seq: [10, 11, 12], maxPoint: 12 },
  { seq: [9, 10, 11], maxPoint: 11 },
  { seq: [8, 9, 10], maxPoint: 10 },
  { seq: [7, 8, 9], maxPoint: 9 },
  { seq: [6, 7, 8], maxPoint: 8 },
  { seq: [5, 6, 7], maxPoint: 7 },
  { seq: [4, 5, 6], maxPoint: 6 },
  { seq: [3, 4, 5], maxPoint: 5 },
  { seq: [2, 3, 4], maxPoint: 4 },
  { seq: [14, 2, 3], maxPoint: 3 },
];

function matchTriplePair(normals: Card[], wildCount: number): { ok: boolean; maxPoint: number } {
  const counts = countBy(normals, (c) => c.rank);
  for (const cnt of counts.values()) if (cnt > 2) return { ok: false, maxPoint: 0 };
  const ranks = Array.from(counts.keys());
  for (const w of TRIPLE_PAIR_WINDOWS) {
    if (!ranks.every((r) => w.seq.includes(r))) continue;
    let needed = 0;
    for (const r of w.seq) needed += 2 - (counts.get(r) ?? 0);
    if (needed === wildCount) return { ok: true, maxPoint: w.maxPoint };
  }
  return { ok: false, maxPoint: 0 };
}

const STEEL_PLATE_WINDOWS: Array<{ seq: number[]; maxPoint: number }> = [
  { seq: [13, 14], maxPoint: 14 },
  { seq: [12, 13], maxPoint: 13 },
  { seq: [11, 12], maxPoint: 12 },
  { seq: [10, 11], maxPoint: 11 },
  { seq: [9, 10], maxPoint: 10 },
  { seq: [8, 9], maxPoint: 9 },
  { seq: [7, 8], maxPoint: 8 },
  { seq: [6, 7], maxPoint: 7 },
  { seq: [5, 6], maxPoint: 6 },
  { seq: [4, 5], maxPoint: 5 },
  { seq: [3, 4], maxPoint: 4 },
  { seq: [2, 3], maxPoint: 3 },
  { seq: [14, 2], maxPoint: 2 },
];

function matchSteelPlate(normals: Card[], wildCount: number): { ok: boolean; maxPoint: number } {
  const counts = countBy(normals, (c) => c.rank);
  for (const cnt of counts.values()) if (cnt > 3) return { ok: false, maxPoint: 0 };
  const ranks = Array.from(counts.keys());
  for (const w of STEEL_PLATE_WINDOWS) {
    if (!ranks.every((r) => w.seq.includes(r))) continue;
    let needed = 0;
    for (const r of w.seq) needed += 3 - (counts.get(r) ?? 0);
    if (needed === wildCount) return { ok: true, maxPoint: w.maxPoint };
  }
  return { ok: false, maxPoint: 0 };
}

export function evaluateHand(cards: Card[], levelRank: number): HandPattern {
  const n = cards.length;
  if (n === 0) return { type: "INVALID", mainWeight: 0, length: 0, cards: [] };

  const jokers = cards.filter((c) => c.suit === 4);
  if (jokers.length === 4 && n === 4) {
    return { type: "KING_BOMB", mainWeight: 999, length: 4, cards };
  }
  if (jokers.length > 0) {
    if (n === 1) return { type: "SINGLE", mainWeight: jokers[0].weight, length: 1, cards };
    if (n === 2 && jokers[0].rank === jokers[1].rank) {
      return { type: "PAIR", mainWeight: jokers[0].weight, length: 2, cards };
    }
    return { type: "INVALID", mainWeight: 0, length: n, cards };
  }

  const wilds = cards.filter((c) => c.isWild);
  const normals = cards.filter((c) => !c.isWild);
  const wCount = wilds.length;

  if (normals.length === 0) {
    return { type: n === 1 ? "SINGLE" : "PAIR", mainWeight: 15, length: n, cards };
  }

  const normalRanks = new Set(normals.map((c) => c.rank));
  if (n >= 4 && n <= 10 && normalRanks.size === 1) {
    return {
      type: getBombPatternType(n),
      mainWeight: calcCardWeight(normals[0].rank, levelRank),
      length: n,
      cards,
    };
  }

  if (n === 5) {
    const suits = new Set(normals.map((c) => c.suit));
    if (suits.size === 1) {
      const sf = matchStraight(normals, wCount);
      if (sf.ok) return { type: "STRAIGHT_FLUSH", mainWeight: sf.maxPoint, length: 5, cards };
    }
  }

  switch (n) {
    case 1:
      return { type: "SINGLE", mainWeight: normals[0].weight, length: 1, cards };
    case 2:
      if (normalRanks.size === 1) {
        return { type: "PAIR", mainWeight: normals[0].weight, length: 2, cards };
      }
      break;
    case 3:
      if (normalRanks.size === 1) {
        return { type: "TRIPLE", mainWeight: normals[0].weight, length: 3, cards };
      }
      break;
    case 5: {
      const straight = matchStraight(normals, wCount);
      if (straight.ok) return { type: "STRAIGHT", mainWeight: straight.maxPoint, length: 5, cards };
      const fh = matchFullHouse(normals, wCount, levelRank);
      if (fh.ok) return { type: "FULL_HOUSE", mainWeight: fh.tripleWeight, length: 5, cards };
      break;
    }
    case 6: {
      const steel = matchSteelPlate(normals, wCount);
      if (steel.ok) return { type: "STEEL_PLATE", mainWeight: steel.maxPoint, length: 6, cards };
      const tp = matchTriplePair(normals, wCount);
      if (tp.ok) return { type: "TRIPLE_PAIR", mainWeight: tp.maxPoint, length: 6, cards };
      break;
    }
    default:
      break;
  }

  return { type: "INVALID", mainWeight: 0, length: n, cards };
}

export function canBeatPattern(curr: HandPattern, prev: HandPattern | null): boolean {
  if (curr.type === "INVALID") return false;
  if (!prev || prev.type === "INVALID") return true;

  const currPrio = getTypePriority(curr.type);
  const prevPrio = getTypePriority(prev.type);

  if (currPrio >= 3 || prevPrio >= 3) {
    if (currPrio !== prevPrio) return currPrio > prevPrio;
    if (curr.type === "BOMB_8_PLUS" && curr.length !== prev.length) return curr.length > prev.length;
    return curr.mainWeight > prev.mainWeight;
  }

  if (curr.type !== prev.type || curr.length !== prev.length) return false;
  return curr.mainWeight > prev.mainWeight;
}

// ==================== 3. 进贡 / 还贡合法性 ====================

export function getEligibleTributeCards(hand: Card[]): Card[] {
  const nonWild = hand.filter((c) => !c.isWild);
  const pool = nonWild.length > 0 ? nonWild : hand;
  const maxW = Math.max(...pool.map((c) => c.weight));
  return pool.filter((c) => c.weight === maxW);
}

export function getEligibleReturnCards(hand: Card[]): { cards: Card[]; isFallback: boolean } {
  const normal = hand.filter((c) => !c.isWild && c.rank <= 10);
  if (normal.length > 0) return { cards: normal, isFallback: false };
  const minW = Math.min(...hand.map((c) => c.weight));
  return { cards: hand.filter((c) => c.weight === minW), isFallback: true };
}

// ==================== 4. 单步 AI / 托管决策器 ====================

function generateLegalMoves(hand: Card[], prev: HandPattern | null, levelRank: number): Card[][] {
  const moves: Card[][] = [];
  const sorted = [...hand].sort((a, b) => a.weight - b.weight || a.suit - b.suit);

  for (const c of sorted) {
    if (canBeatPattern(evaluateHand([c], levelRank), prev)) moves.push([c]);
  }

  const byRank = new Map<number, Card[]>();
  for (const c of sorted) {
    if (c.suit === 4 || c.isWild) continue;
    const arr = byRank.get(c.rank) ?? [];
    arr.push(c);
    byRank.set(c.rank, arr);
  }
  for (const group of byRank.values()) {
    if (group.length >= 2) {
      const cand = group.slice(0, 2);
      if (canBeatPattern(evaluateHand(cand, levelRank), prev)) moves.push(cand);
    }
    if (group.length >= 3) {
      const cand = group.slice(0, 3);
      if (canBeatPattern(evaluateHand(cand, levelRank), prev)) moves.push(cand);
    }
  }

  const wilds = sorted.filter((c) => c.isWild);
  for (const group of byRank.values()) {
    for (let wTake = 0; wTake <= wilds.length; wTake++) {
      const total = group.length + wTake;
      if (total < 4 || total > 10) continue;
      const cand = [...group, ...wilds.slice(0, wTake)];
      const pat = evaluateHand(cand, levelRank);
      if (getTypePriority(pat.type) >= 3 && canBeatPattern(pat, prev)) moves.push(cand);
    }
  }

  return moves;
}

export function decideBotTributeCard(hand: Card[]): Card {
  const eligible = getEligibleTributeCards(hand);
  return [...eligible].sort((a, b) => a.suit - b.suit)[0];
}

export function decideBotReturnCard(hand: Card[]): Card {
  const { cards } = getEligibleReturnCards(hand);
  return [...cards].sort((a, b) => a.weight - b.weight || a.rank - b.rank)[0];
}

export function decideBotPlay(ctx: MatchContext, seatNo: number): { isPass: boolean; cardIds: number[] } {
  const hand = ctx.hands[seatNo] ?? [];
  if (hand.length === 0) return { isPass: true, cardIds: [] };

  const isFreeLead = ctx.lastTrickWinnerSeat === null || ctx.lastTrickWinnerSeat === seatNo;
  const prev = isFreeLead ? null : ctx.lastTrickPattern;
  const meta = ctx.seatMeta[seatNo];
  const myTeam = meta.team;

  if (!isFreeLead && ctx.lastTrickWinnerSeat !== null) {
    const winnerTeam = ctx.seatMeta[ctx.lastTrickWinnerSeat].team;
    if (winnerTeam === myTeam) {
      if (meta.botDifficulty === "EASY") {
        const moves = generateLegalMoves(hand, prev, ctx.levelRank);
        if (moves.length > 0 && Math.random() < 0.5) {
          return { isPass: false, cardIds: moves[0].map((c) => c.id) };
        }
      }
      return { isPass: true, cardIds: [] };
    }
  }

  const moves = generateLegalMoves(hand, prev, ctx.levelRank);
  if (moves.length === 0) return { isPass: true, cardIds: [] };

  if (!isFreeLead && prev && getTypePriority(prev.type) === 2 && meta.botDifficulty !== "EASY") {
    const nonBombMoves = moves.filter((m) => getTypePriority(evaluateHand(m, ctx.levelRank).type) === 2);
    if (nonBombMoves.length > 0) return { isPass: false, cardIds: nonBombMoves[0].map((c) => c.id) };
    const opponentMinCards = Object.values(ctx.seatMeta)
      .filter((m) => m.team !== myTeam)
      .reduce((min, m) => Math.min(min, (ctx.hands[m.seatNo] ?? []).length), 27);
    if (opponentMinCards > 4) return { isPass: true, cardIds: [] };
  }

  return { isPass: false, cardIds: moves[0].map((c) => c.id) };
}

// ==================== 5. Play Center 状态机引擎 ====================

export class PlayCenterEngine {
  private ctx: MatchContext;
  private queue: MatchEvent[] = [];
  private processing = false;
  private outbox: GameEvent[] = [];
  private readonly rules: RuleConfig;

  constructor(
    matchId: string,
    roomId: string,
    playerConfigs: Array<{ userId: string; isBot: boolean; difficulty?: BotDifficulty }>,
    rules: Partial<RuleConfig> = {}
  ) {
    this.rules = { ...DEFAULT_RULE_CONFIG, ...rules };
    const seatMeta: Record<number, SeatMeta> = {};
    for (let i = 0; i < 4; i++) {
      const cfg = playerConfigs[i] ?? { userId: `bot_${i}`, isBot: true, difficulty: "MEDIUM" as BotDifficulty };
      seatMeta[i] = {
        seatNo: i,
        userId: cfg.userId,
        team: (i % 2) as 0 | 1,
        isBot: cfg.isBot,
        botDifficulty: cfg.difficulty ?? "MEDIUM",
        isHostage: cfg.isBot,
        timeoutCount: 0,
      };
    }
    this.ctx = {
      matchId,
      roomId,
      epoch: 1,
      seqNo: 0,
      roundNo: 0,
      teamLevels: [2, 2],
      attackTeam: null,
      failACount: [0, 0],
      matchState: "MATCH_IDLE",
      roundState: "R_INIT",
      levelRank: 2,
      hands: { 0: [], 1: [], 2: [], 3: [] },
      finishedOrder: [],
      currentTurnSeat: 0,
      turnSeq: 0,
      lastTrickWinnerSeat: null,
      lastTrickPattern: null,
      consecutivePasses: 0,
      tributeMode: "NONE",
      tributeTasks: [],
      seatMeta,
      lastSettlement: null,
      matchWinnerTeam: null,
      logs: [],
    };
  }

  public getSnapshot(): MatchContext {
    return structuredClone(this.ctx);
  }

  public getRuleConfig(): RuleConfig {
    return { ...this.rules };
  }

  private log(msg: string): void {
    this.ctx.logs.push(`[#${this.ctx.epoch}.${this.ctx.seqNo}|R${this.ctx.roundNo}|${this.ctx.roundState}] ${msg}`);
  }

  /** 只有对外广播的事件才消耗 seqNo；内部派生事件（Bot 代打）不额外占用 */
  private emit(kind: GameEvent["kind"], seatNo?: number, payload?: unknown): void {
    this.ctx.seqNo += 1;
    this.outbox.push({ seqNo: this.ctx.seqNo, kind, seatNo, payload });
  }

  private takeOutbox(): GameEvent[] {
    const out = this.outbox;
    this.outbox = [];
    return out;
  }

  private reject(error: string): DispatchResult {
    this.emit("REJECTED", undefined, { reason: error });
    return { ok: false, error, events: this.takeOutbox() };
  }

  /**
   * 投递事件。串行队列保证强一致性；返回本次处理产生的对外增量事件。
   * 调用方（网络层）必须用“连接绑定的座位号”覆盖事件中的 seatNo，引擎只信任该值。
   */
  public dispatch(event: MatchEvent): DispatchResult {
    this.queue.push(event);
    if (this.processing) {
      return { ok: true, events: [] };
    }
    this.processing = true;
    let result: DispatchResult = { ok: true, events: [] };
    try {
      while (this.queue.length > 0) {
        const evt = this.queue.shift()!;
        result = this.reduce(evt);
        if (!result.ok) break;
      }
    } finally {
      this.processing = false;
    }
    return { ok: result.ok, error: result.error, events: this.takeOutbox() };
  }

  private reduce(evt: MatchEvent): DispatchResult {
    switch (evt.type) {
      case "EVT_START_MATCH": {
        if (this.ctx.matchState !== "MATCH_IDLE") return this.reject("比赛已开始");
        this.ctx.matchState = "MATCH_ACTIVE";
        return this.startNewRound(1, evt.firstLeaderSeat);
      }
      case "EVT_START_NEXT_ROUND": {
        if (this.ctx.roundState !== "R_ROUND_OVER") return this.reject("当前不在局间结算阶段");
        return this.startNewRound(this.ctx.roundNo + 1, 0);
      }
      case "EVT_TOGGLE_HOSTAGE": {
        const meta = this.ctx.seatMeta[evt.seatNo];
        if (!meta) return this.reject("无效座位");
        meta.isHostage = evt.enable;
        if (evt.enable) meta.timeoutCount = 0;
        this.log(`座位 ${evt.seatNo} 托管状态 -> ${evt.enable}`);
        this.emit("HOSTAGE_CHANGED", evt.seatNo, { enable: evt.enable });
        return { ok: true, events: [] };
      }
      case "EVT_HOST_LOST": {
        if (this.ctx.matchState !== "MATCH_ACTIVE") return this.reject("当前不在进行中状态");
        this.ctx.matchState = "MATCH_MIGRATING";
        this.log("Host 失联，进入迁移态");
        return { ok: true, events: [] };
      }
      case "EVT_MIGRATE_OK": {
        const restored = structuredClone(evt.snapshot);
        restored.epoch += 1;
        restored.seqNo = 0;
        restored.matchState = "MATCH_ACTIVE";
        this.ctx = restored;
        this.log(`迁移完成，进入纪元 ${this.ctx.epoch}`);
        this.emit("ROUND_STARTED", undefined, { epoch: this.ctx.epoch, roundState: this.ctx.roundState });
        return { ok: true, events: [] };
      }
      case "EVT_BOT_STEP": {
        return this.runBotStep(evt.seatNo ?? this.ctx.currentTurnSeat);
      }
      default:
        break;
    }

    // 轮次校验：带 turnSeq 的行牌操作必须与当前轮次一致，拒绝迟到的请求
    if ("turnSeq" in evt && evt.turnSeq !== this.ctx.turnSeq) {
      return this.reject("轮次已变化，操作已过期");
    }

    switch (this.ctx.roundState) {
      case "R_TRIBUTE_WAIT":
        return this.handleSubmitTribute(evt);
      case "R_RETURN_TRIBUTE_WAIT":
        return this.handleSubmitReturnTribute(evt);
      case "R_PLAYING":
        return this.handlePlayingEvent(evt);
      default:
        return this.reject("当前状态不接受该操作");
    }
  }

  private handlePlayingEvent(evt: MatchEvent): DispatchResult {
    if (evt.type === "EVT_TURN_TIMEOUT") {
      if (evt.seatNo !== this.ctx.currentTurnSeat) return this.reject("尚未轮到该座位");
      const meta = this.ctx.seatMeta[evt.seatNo];
      meta.timeoutCount += 1;
      if (meta.timeoutCount >= this.rules.autoHostageTimeoutCount) meta.isHostage = true;
      this.log(`座位 ${evt.seatNo} 操作超时（连续 ${meta.timeoutCount} 次）`);
      return this.runBotStep(evt.seatNo);
    }
    if (evt.type === "EVT_PLAY_CARDS") {
      if (evt.seatNo !== this.ctx.currentTurnSeat) return this.reject("尚未轮到该座位出牌");
      if (this.ctx.finishedOrder.includes(evt.seatNo)) return this.reject("该玩家已出完手牌");

      const hand = this.ctx.hands[evt.seatNo];
      const selected: Card[] = [];
      for (const cid of evt.cardIds) {
        const found = hand.find((c) => c.id === cid);
        if (!found) return this.reject(`手牌中无牌 id=${cid}`);
        selected.push(found);
      }
      const pattern = evaluateHand(selected, this.ctx.levelRank);
      if (pattern.type === "INVALID") return this.reject("非法的掼蛋牌型");

      const isFreeLead = this.ctx.lastTrickWinnerSeat === null || this.ctx.lastTrickWinnerSeat === evt.seatNo;
      const prevPattern = isFreeLead ? null : this.ctx.lastTrickPattern;
      if (!canBeatPattern(pattern, prevPattern)) return this.reject("出牌无法压制当前桌面牌型");

      for (const c of selected) this.removeCardFromHand(evt.seatNo, c.id);
      this.ctx.lastTrickPattern = pattern;
      this.ctx.lastTrickWinnerSeat = evt.seatNo;
      this.ctx.consecutivePasses = 0;
      this.ctx.seatMeta[evt.seatNo].timeoutCount = 0;
      this.emit("PLAYED", evt.seatNo, {
        pattern: { type: pattern.type, mainWeight: pattern.mainWeight, length: pattern.length },
        cardIds: selected.map((c) => c.id),
        remainingCount: this.ctx.hands[evt.seatNo].length,
      });
      this.log(`座位 ${evt.seatNo} 出牌 [${pattern.type} weight=${pattern.mainWeight}]，剩 ${this.ctx.hands[evt.seatNo].length} 张`);

      if (this.ctx.hands[evt.seatNo].length === 0) {
        this.ctx.finishedOrder.push(evt.seatNo);
        const partner = (evt.seatNo + 2) % 4;
        // 双下提前结束：同队两人分别为头游与二游
        if (this.ctx.finishedOrder.length === 2 && this.ctx.finishedOrder[0] === partner) {
          return this.finishRoundByDoubleDown();
        }
        if (this.ctx.finishedOrder.length >= 3) {
          const remainingSeat = [0, 1, 2, 3].find((s) => !this.ctx.finishedOrder.includes(s))!;
          this.ctx.finishedOrder.push(remainingSeat);
          return this.settleRound();
        }
      }

      this.advanceTurnFrom(evt.seatNo);
      return { ok: true, events: [] };
    }
    if (evt.type === "EVT_PASS_TURN") {
      if (evt.seatNo !== this.ctx.currentTurnSeat) return this.reject("尚未轮到该座位");
      const isFreeLead = this.ctx.lastTrickWinnerSeat === null || this.ctx.lastTrickWinnerSeat === evt.seatNo;
      if (isFreeLead) return this.reject("拥有自由出牌权时不能选择不出");

      this.ctx.consecutivePasses += 1;
      this.emit("PASSED", evt.seatNo);
      this.log(`座位 ${evt.seatNo} 选择不出`);

      const winnerSeat = this.ctx.lastTrickWinnerSeat!;
      const winnerFinished = this.ctx.finishedOrder.includes(winnerSeat);
      // 仍未出完、且不是本轮最大牌持有者的玩家数量
      const waitingCount = [0, 1, 2, 3].filter(
        (s) => !this.ctx.finishedOrder.includes(s) && s !== winnerSeat
      ).length;
      const trickOver = this.ctx.consecutivePasses >= waitingCount;

      if (!trickOver) {
        this.advanceTurnFrom(evt.seatNo);
        return { ok: true, events: [] };
      }

      this.ctx.lastTrickPattern = null;
      this.ctx.consecutivePasses = 0;
      if (winnerFinished) {
        // 接风：出完牌者的对家获得自由出牌权（此时对家必然仍在行牌中，否则已双下结束）
        const partnerSeat = (winnerSeat + 2) % 4;
        this.ctx.lastTrickWinnerSeat = partnerSeat;
        this.ctx.currentTurnSeat = partnerSeat;
        this.ctx.turnSeq += 1;
        this.emit("JIEFENG", partnerSeat);
        this.log(`触发【接风】，座位 ${partnerSeat} 获得自由出牌权`);
      } else {
        this.ctx.currentTurnSeat = winnerSeat;
        this.ctx.turnSeq += 1;
      }
      this.emit("TURN_CHANGED", this.ctx.currentTurnSeat);
      return { ok: true, events: [] };
    }
    return this.reject("当前为出牌阶段");
  }

  private handleSubmitTribute(evt: MatchEvent): DispatchResult {
    if (evt.type !== "EVT_SUBMIT_TRIBUTE") return this.reject("当前为进贡阶段");
    const task = this.ctx.tributeTasks.find((t) => t.fromSeat === evt.seatNo && !t.tributedCard);
    if (!task) return this.reject("该座位无需进贡或已完成进贡");
    if (!task.eligibleTributeIds.includes(evt.cardId)) {
      return this.reject("必须进贡手中最大的合法牌（逢人配不可进贡）");
    }
    const card = this.removeCardFromHand(evt.seatNo, evt.cardId);
    if (!card) return this.reject("手牌中不存在该牌");
    task.tributedCard = card;
    this.emit("TRIBUTE_SUBMITTED", evt.seatNo, { weight: card.weight });
    this.log(`座位 ${evt.seatNo} 进贡 weight=${card.weight}`);

    if (this.ctx.tributeTasks.every((t) => t.tributedCard !== null)) {
      this.assignTributeTargets();
      this.ctx.roundState = "R_RETURN_TRIBUTE_WAIT";
      for (const t of this.ctx.tributeTasks) {
        this.ctx.hands[t.toSeat!].push(t.tributedCard!);
        const eligible = getEligibleReturnCards(this.ctx.hands[t.toSeat!]);
        this.emit("RETURN_REQUIRED", t.toSeat!, {
          fromSeat: t.fromSeat,
          isFallback: eligible.isFallback,
          eligibleReturnIds: eligible.cards.map((c) => c.id),
        });
      }
      this.log("全员进贡完成，进入还贡阶段");
    }
    return { ok: true, events: [] };
  }

  /**
   * 双下进贡配对：两张贡牌都提交后才确定。
   * 点数不同：牌大者给头游，牌小者给二游。
   * 点数相同：按顺时针方向进贡（逆时针行牌下即头游上家 -> 头游，头游下家 -> 二游）。
   */
  private assignTributeTargets(): void {
    if (this.ctx.tributeMode === "SINGLE") {
      const prev = this.ctx.lastSettlement!.finishedOrder;
      this.ctx.tributeTasks[0].toSeat = prev[0];
      return;
    }
    const prev = this.ctx.lastSettlement!.finishedOrder;
    const headSeat = prev[0];
    const secondSeat = prev[1];
    const [a, b] = this.ctx.tributeTasks;
    const wa = a.tributedCard!.weight;
    const wb = b.tributedCard!.weight;
    if (wa !== wb) {
      a.toSeat = wa > wb ? headSeat : secondSeat;
      b.toSeat = wa > wb ? secondSeat : headSeat;
      return;
    }
    // 同点：头游的上家进贡给头游
    const upstreamOfHead = (headSeat + 1) % 4;
    a.toSeat = a.fromSeat === upstreamOfHead ? headSeat : secondSeat;
    b.toSeat = a.toSeat === headSeat ? secondSeat : headSeat;
  }

  private handleSubmitReturnTribute(evt: MatchEvent): DispatchResult {
    if (evt.type !== "EVT_SUBMIT_RETURN_TRIBUTE") return this.reject("当前为还贡阶段");
    const task = this.ctx.tributeTasks.find((t) => t.toSeat === evt.seatNo && !t.returnedCard);
    if (!task) return this.reject("该座位无需还贡或已完成还贡");
    const card = this.ctx.hands[evt.seatNo].find((c) => c.id === evt.cardId);
    if (!card) return this.reject("手牌中不存在该牌");
    const eligible = getEligibleReturnCards(this.ctx.hands[evt.seatNo]);
    if (!eligible.cards.some((c) => c.id === card.id)) {
      return this.reject(eligible.isFallback ? "全手牌均大于 10，必须还最小的牌" : "还贡牌点数必须不超过 10 且不能为逢人配");
    }

    this.removeCardFromHand(evt.seatNo, evt.cardId);
    task.returnedCard = card;
    this.ctx.hands[task.fromSeat].push(card);
    this.emit("RETURN_SUBMITTED", evt.seatNo, { toSeat: task.fromSeat });
    this.log(`座位 ${evt.seatNo} 向座位 ${task.fromSeat} 还贡 rank=${card.rank}`);

    if (this.ctx.tributeTasks.every((t) => t.returnedCard !== null)) {
      this.ctx.roundState = "R_PLAYING";
      this.ctx.lastTrickWinnerSeat = null;
      this.ctx.lastTrickPattern = null;
      this.ctx.consecutivePasses = 0;
      // 单下：末游先出。双下：进贡牌大者先出；同点则头游下家先出（即配对时进贡给二游的一方）。
      if (this.ctx.tributeMode === "SINGLE") {
        this.ctx.currentTurnSeat = this.ctx.tributeTasks[0].fromSeat;
      } else {
        const toHead = this.ctx.tributeTasks.find((t) => t.toSeat === this.ctx.lastSettlement!.finishedOrder[0])!;
        const sameWeight = this.ctx.tributeTasks.every((t) => t.tributedCard!.weight === toHead.tributedCard!.weight);
        this.ctx.currentTurnSeat = sameWeight
          ? this.ctx.tributeTasks.find((t) => t !== toHead)!.fromSeat
          : toHead.fromSeat;
      }
      this.ctx.turnSeq += 1;
      this.emit("TURN_CHANGED", this.ctx.currentTurnSeat);
      this.log(`还贡完成，由座位 ${this.ctx.currentTurnSeat} 首出`);
    }
    return { ok: true, events: [] };
  }

  private runBotStep(targetSeat: number): DispatchResult {
    const meta = this.ctx.seatMeta[targetSeat];
    if (!meta || (!meta.isBot && !meta.isHostage)) {
      return this.reject("目标座位非 AI 或未开启托管");
    }

    if (this.ctx.roundState === "R_TRIBUTE_WAIT") {
      const task = this.ctx.tributeTasks.find((t) => t.fromSeat === targetSeat && !t.tributedCard);
      if (!task) return this.reject("当前无需 AI 进贡");
      const card = decideBotTributeCard(this.ctx.hands[targetSeat]);
      return this.handleSubmitTribute({ type: "EVT_SUBMIT_TRIBUTE", seatNo: targetSeat, cardId: card.id });
    }
    if (this.ctx.roundState === "R_RETURN_TRIBUTE_WAIT") {
      const task = this.ctx.tributeTasks.find((t) => t.toSeat === targetSeat && !t.returnedCard);
      if (!task) return this.reject("当前无需 AI 还贡");
      const card = decideBotReturnCard(this.ctx.hands[targetSeat]);
      return this.handleSubmitReturnTribute({ type: "EVT_SUBMIT_RETURN_TRIBUTE", seatNo: targetSeat, cardId: card.id });
    }
    if (this.ctx.roundState === "R_PLAYING") {
      if (targetSeat !== this.ctx.currentTurnSeat) return this.reject("尚未轮到该 AI 出牌");
      const decision = decideBotPlay(this.ctx, targetSeat);
      return decision.isPass
        ? this.handlePlayingEvent({ type: "EVT_PASS_TURN", seatNo: targetSeat, turnSeq: this.ctx.turnSeq })
        : this.handlePlayingEvent({ type: "EVT_PLAY_CARDS", seatNo: targetSeat, cardIds: decision.cardIds, turnSeq: this.ctx.turnSeq });
    }
    return this.reject("当前状态不支持 AI 行动");
  }

  private removeCardFromHand(seatNo: number, cardId: number): Card | null {
    const hand = this.ctx.hands[seatNo];
    const idx = hand.findIndex((c) => c.id === cardId);
    if (idx === -1) return null;
    return hand.splice(idx, 1)[0];
  }

  /** 出牌/过牌后轮到下一位仍未出完的玩家 */
  private advanceTurnFrom(fromSeat: number): void {
    this.ctx.currentTurnSeat = this.findNextActiveSeat(fromSeat);
    this.ctx.turnSeq += 1;
    this.emit("TURN_CHANGED", this.ctx.currentTurnSeat);
  }

  private findNextActiveSeat(fromSeat: number): number {
    for (let offset = 1; offset <= 4; offset++) {
      const candidate = (fromSeat + offset) % 4;
      if (!this.ctx.finishedOrder.includes(candidate)) return candidate;
    }
    return fromSeat;
  }

  private startNewRound(roundNo: number, firstLeaderSeat: number): DispatchResult {
    this.ctx.roundNo = roundNo;
    this.ctx.roundState = "R_DEALING";
    const activeTeam = this.ctx.attackTeam ?? 0;
    this.ctx.levelRank = this.ctx.teamLevels[activeTeam];

    const deck = createDeck(this.ctx.levelRank, true);
    this.ctx.hands = {
      0: deck.slice(0, 27),
      1: deck.slice(27, 54),
      2: deck.slice(54, 81),
      3: deck.slice(81, 108),
    };
    this.ctx.finishedOrder = [];
    this.ctx.lastTrickWinnerSeat = null;
    this.ctx.lastTrickPattern = null;
    this.ctx.consecutivePasses = 0;
    this.ctx.tributeTasks = [];
    this.ctx.tributeMode = "NONE";
    for (const s of [0, 1, 2, 3]) this.ctx.seatMeta[s].timeoutCount = 0;
    this.emit("ROUND_STARTED", undefined, { roundNo, levelRank: this.ctx.levelRank });
    this.log(`第 ${roundNo} 局开始，当前级牌=${this.ctx.levelRank}`);

    if (roundNo === 1) {
      this.ctx.roundState = "R_PLAYING";
      this.ctx.currentTurnSeat = firstLeaderSeat;
      this.ctx.turnSeq += 1;
      this.emit("TURN_CHANGED", firstLeaderSeat);
      return { ok: true, events: [] };
    }

    const prevOrder = this.ctx.lastSettlement!.finishedOrder;
    const headSeat = prevOrder[0];
    const secondSeat = prevOrder[1];
    const thirdSeat = prevOrder[2];
    const lastSeat = prevOrder[3];
    const isDoubleDown = this.ctx.seatMeta[headSeat].team === this.ctx.seatMeta[secondSeat].team;
    const countBigJokers = (seat: number) => this.ctx.hands[seat].filter((c) => c.rank === 16).length;

    if (isDoubleDown) {
      if (countBigJokers(thirdSeat) + countBigJokers(lastSeat) >= 2) {
        this.ctx.tributeMode = "ANTI_TRIBUTE";
        this.ctx.roundState = "R_PLAYING";
        this.ctx.currentTurnSeat = headSeat;
        this.ctx.turnSeq += 1;
        this.emit("TURN_CHANGED", headSeat);
        this.log("双下合计抓双大王，触发【抗贡】");
        return { ok: true, events: [] };
      }
      this.ctx.tributeMode = "DOUBLE";
      for (const s of [thirdSeat, lastSeat]) {
        this.ctx.tributeTasks.push({
          fromSeat: s,
          toSeat: null,
          tributedCard: null,
          returnedCard: null,
          eligibleTributeIds: getEligibleTributeCards(this.ctx.hands[s]).map((c) => c.id),
        });
      }
    } else {
      if (countBigJokers(lastSeat) >= 2) {
        this.ctx.tributeMode = "ANTI_TRIBUTE";
        this.ctx.roundState = "R_PLAYING";
        this.ctx.currentTurnSeat = headSeat;
        this.ctx.turnSeq += 1;
        this.emit("TURN_CHANGED", headSeat);
        this.log("末游抓双大王，触发【抗贡】");
        return { ok: true, events: [] };
      }
      this.ctx.tributeMode = "SINGLE";
      this.ctx.tributeTasks.push({
        fromSeat: lastSeat,
        toSeat: null,
        tributedCard: null,
        returnedCard: null,
        eligibleTributeIds: getEligibleTributeCards(this.ctx.hands[lastSeat]).map((c) => c.id),
      });
    }

    this.ctx.roundState = "R_TRIBUTE_WAIT";
    for (const t of this.ctx.tributeTasks) {
      this.emit("TRIBUTE_REQUIRED", t.fromSeat, { eligibleTributeIds: t.eligibleTributeIds });
    }
    return { ok: true, events: [] };
  }

  /** 双下提前结束：剩余两家中手牌少者为三游，多者为末游 */
  private finishRoundByDoubleDown(): DispatchResult {
    const remaining = [0, 1, 2, 3].filter((s) => !this.ctx.finishedOrder.includes(s));
    remaining.sort((a, b) => {
      const diff = this.ctx.hands[a].length - this.ctx.hands[b].length;
      return diff !== 0 ? diff : a - b;
    });
    this.ctx.finishedOrder.push(...remaining);
    this.log("同队包揽头游与二游，本局提前结束（双下）");
    return this.settleRound();
  }

  private settleRound(): DispatchResult {
    this.ctx.roundState = "R_ROUND_SETTLING";
    const order = [...this.ctx.finishedOrder];
    const winTeam = this.ctx.seatMeta[order[0]].team;
    const secondTeam = this.ctx.seatMeta[order[1]].team;
    const thirdTeam = this.ctx.seatMeta[order[2]].team;

    let resultType: RoundSettlement["resultType"] = "LAST_PLACE_WIN";
    let levelGain = 1;
    if (winTeam === secondTeam) {
      resultType = "DOUBLE_DOWN";
      levelGain = 3;
    } else if (winTeam === thirdTeam) {
      resultType = "SINGLE_DOWN";
      levelGain = 2;
    }

    const currentLevel = this.ctx.teamLevels[winTeam];
    const nextLevels: [number, number] = [...this.ctx.teamLevels];
    let passedA = false;
    let matchWinnerTeam: 0 | 1 | null = null;
    let nextRoundState: RoundState = "R_ROUND_OVER";

    // 打 A 的判定只针对“本局打 A 的一方”，即 attackTeam === winTeam
    const isAttackingA = this.ctx.attackTeam === winTeam && this.ctx.levelRank === 14;
    if (isAttackingA) {
      if (resultType === "DOUBLE_DOWN" || resultType === "SINGLE_DOWN") {
        // 头游且搭档不是末游：过 A 成功
        passedA = true;
        matchWinnerTeam = winTeam;
        this.ctx.matchWinnerTeam = winTeam;
        this.ctx.matchState = "MATCH_ENDED";
        nextRoundState = "R_ROUND_OVER";
      } else {
        this.ctx.failACount[winTeam] += 1;
        const limit = this.rules.passAFailLimit;
        if (limit !== null && this.ctx.failACount[winTeam] >= limit) {
          nextLevels[winTeam] = 2;
          this.ctx.failACount[winTeam] = 0;
        }
      }
    } else {
      // 必打 A 原则：最高升至 14（A 级）
      nextLevels[winTeam] = Math.min(14, currentLevel + levelGain);
      this.ctx.failACount[winTeam] = 0;
    }

    this.ctx.teamLevels = nextLevels;
    this.ctx.attackTeam = winTeam;

    const settlement: RoundSettlement = {
      roundNo: this.ctx.roundNo,
      levelRank: this.ctx.levelRank,
      finishedOrder: order,
      winTeam,
      resultType,
      levelGain,
      passedA,
      matchWinnerTeam,
      nextTeamLevels: nextLevels,
      nextAttackTeam: winTeam,
    };
    this.ctx.lastSettlement = settlement;
    this.ctx.roundState = nextRoundState;
    this.emit("ROUND_SETTLED", undefined, settlement);
    this.log(
      `第 ${this.ctx.roundNo} 局结算：名次=[${order.join(",")}]，${resultType} +${levelGain} 级，级别=[${nextLevels.join("/")}]，过A=${passedA}`
    );
    return { ok: true, events: [] };
  }
}

// ==================== 6. 本地自检运行示例 ====================

/**
 * 运行方式：npx tsx doc/playCenter.ts
 * 使用 ESM 入口判断，不再依赖 require.main，以兼容浏览器 / ES Module 环境。
 */
export function runSelfCheck(): MatchContext {
  const engine = new PlayCenterEngine("match_001", "room_888", [
    { userId: "p0", isBot: false },
    { userId: "bot1", isBot: true, difficulty: "MEDIUM" },
    { userId: "bot2", isBot: true, difficulty: "MASTER" },
    { userId: "bot3", isBot: true, difficulty: "EASY" },
  ]);

  engine.dispatch({ type: "EVT_START_MATCH", firstLeaderSeat: 0 });
  for (let i = 0; i < 4; i++) {
    engine.dispatch({ type: "EVT_TOGGLE_HOSTAGE", seatNo: i, enable: true });
  }

  let guard = 0;
  let snap = engine.getSnapshot();
  while (snap.matchState === "MATCH_ACTIVE" && snap.roundState !== "R_ROUND_OVER" && guard < 5000) {
    engine.dispatch({ type: "EVT_BOT_STEP" });
    snap = engine.getSnapshot();
    guard++;
  }

  console.log("第一局结束状态:", snap.roundState);
  console.log("本局结算:", snap.lastSettlement);
  console.log("最近日志:", snap.logs.slice(-6));
  return snap;
}

if (typeof process !== "undefined" && typeof require !== "undefined" && typeof module !== "undefined" && require.main === module) {
  runSelfCheck();
}
