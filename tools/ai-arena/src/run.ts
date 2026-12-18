import {
  simulate,
  simulateDuplicate,
  type SimSeatConfig,
} from "./core.js";
import type { ResolvedEvalJob } from "./config.js";
import type { GameRecord } from "./types.js";

function toSimSeat(spec: ResolvedEvalJob["a"]): SimSeatConfig {
  return spec.params ? { difficulty: spec.difficulty, params: spec.params } : { difficulty: spec.difficulty };
}

/** 跑一个 seed（默认复式两局：A 分别坐 team0 / team1） */
export function runSeedGames(job: ResolvedEvalJob, seed: number): GameRecord[] {
  const sideA = toSimSeat(job.a);
  const sideB = toSimSeat(job.b);
  const extra = {
    maxRounds: job.maxRounds,
    maxStepsPerRound: job.maxStepsPerRound,
  };
  const runs: Array<{ runIndex: 0 | 1; aTeam: 0 | 1; result: ReturnType<typeof simulate> }> = [];
  if (job.duplicate === false) {
    runs.push({
      runIndex: 0,
      aTeam: 0,
      result: simulate({
        ...extra,
        seed,
        mode: job.mode,
        seats: [sideA, sideB, sideA, sideB],
      }),
    });
  } else {
    for (const d of simulateDuplicate(sideA, sideB, seed, job.mode, extra)) {
      runs.push({ runIndex: d.runIndex, aTeam: d.aTeam, result: d.result });
    }
  }
  return runs.map(({ runIndex, aTeam, result }) => {
    const aWon = !result.aborted && result.winnerTeam === aTeam;
    return {
      jobName: job.name,
      seed,
      runIndex,
      mode: job.mode,
      aTeam,
      aWon,
      winnerTeam: result.winnerTeam,
      aborted: result.aborted,
      abortReason: result.abortReason,
      stopReason: result.stopReason,
      rounds: result.rounds,
      totalSteps: result.totalSteps,
      aGain: result.teamGains[aTeam],
      bGain: result.teamGains[aTeam === 0 ? 1 : 0],
      aRoundWins: result.teamRoundWins[aTeam],
      bRoundWins: result.teamRoundWins[aTeam === 0 ? 1 : 0],
      finalTeamLevels: result.finalTeamLevels,
    } satisfies GameRecord;
  });
}

export function runSeeds(job: ResolvedEvalJob, seeds: readonly number[]): GameRecord[] {
  const out: GameRecord[] = [];
  for (const seed of seeds) out.push(...runSeedGames(job, seed));
  return out;
}
