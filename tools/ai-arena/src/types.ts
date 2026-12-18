import type { SimRoundRecord, SimStopReason, SimMode, Team } from "./core.js";

export interface GameRecord {
  jobName: string;
  seed: number;
  /** 0 = A 坐 team0；1 = A 坐 team1；duplicate=false 时只有 0 */
  runIndex: 0 | 1;
  mode: SimMode;
  aTeam: Team;
  aWon: boolean;
  winnerTeam: Team | null;
  aborted: boolean;
  abortReason: string | null;
  stopReason: SimStopReason;
  rounds: SimRoundRecord[];
  totalSteps: number;
  aGain: number;
  bGain: number;
  aRoundWins: number;
  bRoundWins: number;
  finalTeamLevels: [number, number];
}

export interface ConfidenceInterval {
  lower: number;
  upper: number;
}

export interface AggregateReport {
  jobName: string;
  mode: SimMode;
  aLabel: string;
  bLabel: string;
  duplicate: boolean;
  seedCount: number;
  gameCount: number;
  abortedGames: number;
  winsA: number;
  winRateA: number;
  winRate95Wilson: ConfidenceInterval;
  winRate95Bootstrap: ConfidenceInterval;
  avgGainA: number;
  avgGainB: number;
  avgGainDelta: number;
  gainDelta95Bootstrap: ConfidenceInterval;
  roundWinRateA: number;
  avgRoundsPerGame: number;
  avgStepsPerGame: number;
  bootstrapSamples: number;
}
