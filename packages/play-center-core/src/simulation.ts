/**
 * 无 UI、确定性的对弈模拟器（DECISIONS I91）。
 * 供 AI 自对弈基准、tools/ai-arena 离线对弈场和参数搜索共用。
 *
 * 与生产共用 PlayCenterEngine 与全部规则；只做“全 Bot、无定时器”的驱动。
 * 复式评测时同一个 seed 只决定发牌与首出座位，Bot 随机源独立派生，
 * 因此交换双方座位不会改变发牌序列。
 */
import { createRng } from "./deck.js";
import type { BotDifficulty, RoundSettlement, RuleConfig, SeatConfig, Team } from "./types.js";
import type { BotParams } from "./bot-params.js";
import { PlayCenterEngine, type BotDecisionTrace } from "./state-machine.js";

export interface SimSeatConfig {
  difficulty: BotDifficulty;
  params?: Partial<BotParams>;
}

export type SimMode = "single-round" | "full-match";

export interface SimOptions {
  seed: number;
  /** 按座位 0..3 排列；座位 0/2 为 team0，1/3 为 team1 */
  seats: readonly [SimSeatConfig, SimSeatConfig, SimSeatConfig, SimSeatConfig];
  mode?: SimMode;
  /** 安全上限，默认整场 100 轮、单轮 10000 步 */
  maxRounds?: number;
  maxStepsPerRound?: number;
  /** 默认 seed % 4，与既有基准一致 */
  firstLeaderSeat?: number;
  rules?: Partial<RuleConfig>;
  /** 可选：采集每个 Bot 出牌决策（公开信息观察对象 + 决策） */
  onBotDecision?: (trace: BotDecisionTrace) => void;
}

export interface SimRoundRecord {
  roundNo: number;
  dealSeed: number;
  levelRank: number;
  winnerTeam: Team;
  resultType: RoundSettlement["resultType"];
  levelGain: number;
  passedA: boolean;
  finishedOrder: number[];
  teamLevelsAfter: [number, number];
  steps: number;
}

export type SimStopReason = "round-complete" | "passed-a" | "max-rounds" | "max-steps" | "engine-rejected";

export interface SimResult {
  seed: number;
  mode: SimMode;
  firstLeaderSeat: number;
  rounds: SimRoundRecord[];
  /** 单轮 = 该轮胜队；整场 = 过 A 的胜队；未结束/中止为 null */
  winnerTeam: Team | null;
  stopReason: SimStopReason;
  aborted: boolean;
  abortReason: string | null;
  totalSteps: number;
  /** 按 team0/team1 累计的升级分与胜局数 */
  teamGains: [number, number];
  teamRoundWins: [number, number];
  finalTeamLevels: [number, number];
}

export function deriveRoundSeed(baseSeed: number, roundNo: number): number {
  if (roundNo <= 1) return baseSeed >>> 0;
  return mix32((baseSeed >>> 0) ^ Math.imul(roundNo, 0x9e3779b1));
}

function mix32(x: number): number {
  let h = x >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x7feb352d);
  h ^= h >>> 15;
  h = Math.imul(h, 0x846ca68b);
  h ^= h >>> 16;
  return h >>> 0;
}

function botSeedFor(seed: number): number {
  return mix32((seed >>> 0) ^ 0xa5a5a5a5);
}

function emptyResult(seed: number, mode: SimMode, firstLeaderSeat: number): SimResult {
  return {
    seed,
    mode,
    firstLeaderSeat,
    rounds: [],
    winnerTeam: null,
    stopReason: "engine-rejected",
    aborted: true,
    abortReason: null,
    totalSteps: 0,
    teamGains: [0, 0],
    teamRoundWins: [0, 0],
    finalTeamLevels: [2, 2],
  };
}

/**
 * 跑一轮或一整场（打到过 A）。所有座位必须是 Bot。
 * 单轮模式在该轮结算后停止；整场模式自动用派生种子开始下一轮。
 */
export function simulate(options: SimOptions): SimResult {
  const mode = options.mode ?? "single-round";
  const firstLeaderSeat = options.firstLeaderSeat ?? (options.seed >>> 0) % 4;
  const maxRounds = options.maxRounds ?? (mode === "full-match" ? 100 : 1);
  const maxStepsPerRound = options.maxStepsPerRound ?? 10_000;

  const seatConfigs: SeatConfig[] = options.seats.map((s, i) => ({
    userId: `sim_${i}`,
    isBot: true,
    difficulty: s.difficulty,
  }));
  const botParams: Record<number, Partial<BotParams>> = {};
  options.seats.forEach((s, i) => {
    if (s.params) botParams[i] = s.params;
  });

  const engine = new PlayCenterEngine("sim_match", "sim_room", seatConfigs, {
    rng: createRng(mix32((options.seed >>> 0) ^ 0x12345678)),
    botRng: createRng(botSeedFor(options.seed)),
    botParams,
    onBotDecision: options.onBotDecision,
    rules: options.rules,
    now: () => 0,
  });

  const result = emptyResult(options.seed, mode, firstLeaderSeat);
  const start = engine.dispatch({
    type: "EVT_START_MATCH",
    firstLeaderSeat,
    seed: deriveRoundSeed(options.seed, 1),
  });
  if (!start.ok) {
    result.abortReason = `EVT_START_MATCH 被拒绝: ${start.errorCode ?? ""} ${start.error ?? ""}`.trim();
    return result;
  }

  for (let roundNo = 1; roundNo <= maxRounds; roundNo++) {
    let steps = 0;
    let roundStop: SimStopReason | null = null;

    while (true) {
      const ctx = engine.getContext();
      if (ctx.roundState === "R_ROUND_OVER" || ctx.matchState === "MATCH_ENDED") break;
      if (ctx.matchState !== "MATCH_ACTIVE") {
        result.abortReason = `非活跃比赛状态: ${ctx.matchState}`;
        return result;
      }
      const step = engine.dispatch({ type: "EVT_BOT_STEP", seatNo: ctx.currentTurnSeat });
      steps++;
      result.totalSteps++;
      if (!step.ok) {
        result.abortReason = `第 ${roundNo} 轮座位 ${ctx.currentTurnSeat} 的 Bot 步进被拒绝: ${step.errorCode ?? ""} ${step.error ?? ""}`.trim();
        return result;
      }
      if (steps > maxStepsPerRound) {
        roundStop = "max-steps";
        break;
      }
    }

    if (roundStop) {
      result.aborted = true;
      result.stopReason = roundStop;
      result.abortReason = `第 ${roundNo} 轮超过最大步数 ${maxStepsPerRound}`;
      const ctx = engine.getContext();
      result.finalTeamLevels = [...ctx.teamLevels];
      return result;
    }

    const ctx = engine.getContext();
    const settlement = ctx.lastSettlement;
    if (!settlement || settlement.roundNo !== roundNo) {
      result.abortReason = `第 ${roundNo} 轮缺少结算结果`;
      return result;
    }
    result.rounds.push({
      roundNo,
      dealSeed: ctx.seed,
      levelRank: settlement.levelRank,
      winnerTeam: settlement.winTeam,
      resultType: settlement.resultType,
      levelGain: settlement.levelGain,
      passedA: settlement.passedA,
      finishedOrder: [...settlement.finishedOrder],
      teamLevelsAfter: [...settlement.nextTeamLevels],
      steps,
    });
    result.teamGains[settlement.winTeam] += settlement.levelGain;
    result.teamRoundWins[settlement.winTeam] += 1;
    result.finalTeamLevels = [...settlement.nextTeamLevels];

    if (mode === "single-round") {
      result.winnerTeam = settlement.winTeam;
      result.stopReason = "round-complete";
      result.aborted = false;
      return result;
    }
    if (settlement.matchWinnerTeam !== null) {
      result.winnerTeam = settlement.matchWinnerTeam;
      result.stopReason = "passed-a";
      result.aborted = false;
      return result;
    }
    if (settlement.passedA) {
      result.winnerTeam = settlement.winTeam;
      result.stopReason = "passed-a";
      result.aborted = false;
      return result;
    }
    if (roundNo >= maxRounds) {
      result.aborted = true;
      result.stopReason = "max-rounds";
      result.abortReason = `达到最大轮数 ${maxRounds} 仍未过 A`;
      return result;
    }

    const nextRoundNo = roundNo + 1;
    const next = engine.dispatch({
      type: "EVT_START_NEXT_ROUND",
      seed: deriveRoundSeed(options.seed, nextRoundNo),
    });
    if (!next.ok) {
      result.abortReason = `第 ${nextRoundNo} 轮开局被拒绝: ${next.errorCode ?? ""} ${next.error ?? ""}`.trim();
      return result;
    }
  }

  return result;
}

/**
 * 复式（duplicate）评价：同一 seed 下，配置 A 分别坐 team0 与 team1 各跑一次。
 * 返回的 runIndex=0 表示 A 坐 team0，runIndex=1 表示 A 坐 team1。
 */
export function simulateDuplicate(
  sideA: SimSeatConfig,
  sideB: SimSeatConfig,
  seed: number,
  mode: SimMode = "single-round",
  options: Pick<SimOptions, "maxRounds" | "maxStepsPerRound" | "rules" | "onBotDecision"> = {},
): Array<{ runIndex: 0 | 1; aTeam: Team; result: SimResult }> {
  const seatsForAOnTeam0: [SimSeatConfig, SimSeatConfig, SimSeatConfig, SimSeatConfig] = [sideA, sideB, sideA, sideB];
  const seatsForAOnTeam1: [SimSeatConfig, SimSeatConfig, SimSeatConfig, SimSeatConfig] = [sideB, sideA, sideB, sideA];
  return [
    { runIndex: 0, aTeam: 0, result: simulate({ ...options, seed, mode, seats: seatsForAOnTeam0 }) },
    { runIndex: 1, aTeam: 1, result: simulate({ ...options, seed, mode, seats: seatsForAOnTeam1 }) },
  ];
}
