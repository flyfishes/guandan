import type { AggregateReport, ConfidenceInterval, GameRecord } from "./types.js";

export function wilsonInterval(wins: number, n: number, z = 1.959963984540054): ConfidenceInterval {
  if (n <= 0) return { lower: 0, upper: 1 };
  const p = wins / n;
  const denom = 1 + (z * z) / n;
  const center = (p + (z * z) / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom;
  return { lower: Math.max(0, center - half), upper: Math.min(1, center + half) };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo]!;
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (idx - lo);
}

function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

interface ClusterTotals {
  games: number;
  wins: number;
  rounds: number;
  roundWins: number;
  gainA: number;
  gainB: number;
  steps: number;
}

/**
 * 以 seed 为簇做配对 bootstrap：同一个 seed 下的两次复式对局（以及整场的多轮）
 * 作为一个整体重采样，避免把强相关样本当独立样本低估置信区间。
 */
function clusterBootstrap(
  records: readonly GameRecord[],
  samples: number,
  rngSeed: number,
): { winRate: ConfidenceInterval; gainDelta: ConfidenceInterval } {
  const bySeed = new Map<number, ClusterTotals>();
  for (const r of records) {
    let c = bySeed.get(r.seed);
    if (!c) {
      c = { games: 0, wins: 0, rounds: 0, roundWins: 0, gainA: 0, gainB: 0, steps: 0 };
      bySeed.set(r.seed, c);
    }
    c.games += 1;
    if (r.aWon) c.wins += 1;
    c.rounds += r.rounds.length;
    c.roundWins += r.aRoundWins;
    c.gainA += r.aGain;
    c.gainB += r.bGain;
    c.steps += r.totalSteps;
  }
  const clusters = [...bySeed.values()];
  if (clusters.length === 0) {
    const zero = { lower: 0, upper: 1 };
    return { winRate: zero, gainDelta: zero };
  }
  const rng = lcg(rngSeed);
  const winRates: number[] = [];
  const gainDeltas: number[] = [];
  for (let b = 0; b < samples; b++) {
    let games = 0;
    let wins = 0;
    let gainA = 0;
    let gainB = 0;
    for (let i = 0; i < clusters.length; i++) {
      const c = clusters[Math.floor(rng() * clusters.length)]!;
      games += c.games;
      wins += c.wins;
      gainA += c.gainA;
      gainB += c.gainB;
    }
    if (games > 0) {
      winRates.push(wins / games);
      gainDeltas.push((gainA - gainB) / games);
    }
  }
  winRates.sort((a, b) => a - b);
  gainDeltas.sort((a, b) => a - b);
  return {
    winRate: { lower: percentile(winRates, 0.025), upper: percentile(winRates, 0.975) },
    gainDelta: { lower: percentile(gainDeltas, 0.025), upper: percentile(gainDeltas, 0.975) },
  };
}

export function summarize(
  records: readonly GameRecord[],
  meta: { jobName: string; mode: GameRecord["mode"]; aLabel: string; bLabel: string; duplicate: boolean },
  bootstrapSamples = 2000,
): AggregateReport {
  const games = records.length;
  const abortedGames = records.filter((r) => r.aborted).length;
  const winsA = records.filter((r) => r.aWon).length;
  const winRateA = games > 0 ? winsA / games : 0;
  let gainA = 0;
  let gainB = 0;
  let rounds = 0;
  let roundWinsA = 0;
  let steps = 0;
  const seeds = new Set<number>();
  for (const r of records) {
    seeds.add(r.seed);
    gainA += r.aGain;
    gainB += r.bGain;
    rounds += r.rounds.length;
    roundWinsA += r.aRoundWins;
    steps += r.totalSteps;
  }
  const ci = clusterBootstrap(records, bootstrapSamples, 0x1234abcd);
  return {
    jobName: meta.jobName,
    mode: meta.mode,
    aLabel: meta.aLabel,
    bLabel: meta.bLabel,
    duplicate: meta.duplicate,
    seedCount: seeds.size,
    gameCount: games,
    abortedGames,
    winsA,
    winRateA,
    winRate95Wilson: wilsonInterval(winsA, games),
    winRate95Bootstrap: ci.winRate,
    avgGainA: games > 0 ? gainA / games : 0,
    avgGainB: games > 0 ? gainB / games : 0,
    avgGainDelta: games > 0 ? (gainA - gainB) / games : 0,
    gainDelta95Bootstrap: ci.gainDelta,
    roundWinRateA: rounds > 0 ? roundWinsA / rounds : 0,
    avgRoundsPerGame: games > 0 ? rounds / games : 0,
    avgStepsPerGame: games > 0 ? steps / games : 0,
    bootstrapSamples,
  };
}
