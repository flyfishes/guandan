/**
 * AI 自对弈统计基准（DECISIONS I91）。
 *
 * 目的：验证 AI 优化带来可量化的强度提升，并给出置信区间，避免用 160 局的
 * 点估计（标准误约 ±4%）判断 52.5% 这类噪声级差异。
 *
 * 方法：
 *  - 固定种子发牌，复式（strong 分别坐 team0/team1 各跑一次）抵消座位/首出偏差；
 *  - 单轮（一副牌）用于快速回归；整场（打到过 A）用于完整规则验证；
 *  - 每个对阵 80 个 seed × 2 = 160 轮；以 seed 为簇做配对 bootstrap。
 *  - 更高质量的门槛评测（1000 seeds、整场、JSONL 记录）见 tools/ai-arena，
 *    由 `pnpm ai:baseline` 运行并写入 tools/ai-arena/results/baseline.json。
 */
import { describe, expect, it } from "vitest";
import { simulateDuplicate, type SimMode, type SimSeatConfig } from "../src/simulation.js";

type Difficulty = "EASY" | "MEDIUM" | "MASTER";

interface Interval {
  lower: number;
  upper: number;
}

function wilson(wins: number, n: number, z = 1.959963984540054): Interval {
  if (n <= 0) return { lower: 0, upper: 1 };
  const p = wins / n;
  const denom = 1 + (z * z) / n;
  const center = (p + (z * z) / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom;
  return { lower: Math.max(0, center - half), upper: Math.min(1, center + half) };
}

function percentile(sorted: number[], p: number): number {
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo]!;
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (idx - lo);
}

/** 以 seed 为簇的配对 bootstrap（2 局/seed 作为一个整体重采样） */
function clusterBootstrap(groups: boolean[][], samples = 2000): Interval {
  let state = 0x1234abcd;
  const rand = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const rates: number[] = [];
  for (let b = 0; b < samples; b++) {
    let wins = 0;
    let total = 0;
    for (let i = 0; i < groups.length; i++) {
      const g = groups[Math.floor(rand() * groups.length)]!;
      wins += g.filter(Boolean).length;
      total += g.length;
    }
    rates.push(total > 0 ? wins / total : 0);
  }
  rates.sort((a, b) => a - b);
  return { lower: percentile(rates, 0.025), upper: percentile(rates, 0.975) };
}

function seedsFrom(base: number, n: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push(base + i * 7919);
  return out;
}

interface PairResult {
  wins: number;
  total: number;
  rate: number;
  wilson95: Interval;
  bootstrap95: Interval;
}

function evalPair(strong: Difficulty, weak: Difficulty, seedList: readonly number[], mode: SimMode): PairResult {
  const a: SimSeatConfig = { difficulty: strong };
  const b: SimSeatConfig = { difficulty: weak };
  const groups: boolean[][] = [];
  let wins = 0;
  let total = 0;
  for (const seed of seedList) {
    const group: boolean[] = [];
    for (const { aTeam, result } of simulateDuplicate(a, b, seed, mode)) {
      const won = !result.aborted && result.winnerTeam === aTeam;
      group.push(won);
      if (won) wins++;
      total++;
    }
    groups.push(group);
  }
  return {
    wins,
    total,
    rate: total > 0 ? wins / total : 0,
    wilson95: wilson(wins, total),
    bootstrap95: clusterBootstrap(groups),
  };
}

function pct(x: number): string {
  return `${(x * 100).toFixed(1)}%`;
}

describe("AI 自对弈统计基准（DECISIONS I91）", () => {
  // 与旧基准相同的 80 个 seed（2 段 × 40），每 seed 复式两局 = 160 轮/对阵。
  const seedList = [...seedsFrom(13, 40), ...seedsFrom(997, 40)];

  it("单轮：强度阶梯明显，且输出置信区间（不再用点估计判噪声）", () => {
    const masterVsMedium = evalPair("MASTER", "MEDIUM", seedList, "single-round");
    const mediumVsEasy = evalPair("MEDIUM", "EASY", seedList, "single-round");
    const masterVsEasy = evalPair("MASTER", "EASY", seedList, "single-round");

    for (const [name, r] of [
      ["MASTER>MEDIUM", masterVsMedium],
      ["MEDIUM>EASY", mediumVsEasy],
      ["MASTER>EASY", masterVsEasy],
    ] as const) {
      console.info(
        `[AI 基准 single-round] ${name} ${pct(r.rate)} (${r.wins}/${r.total}) ` +
          `Wilson95=[${pct(r.wilson95.lower)}, ${pct(r.wilson95.upper)}] ` +
          `paired-bootstrap95=[${pct(r.bootstrap95.lower)}, ${pct(r.bootstrap95.upper)}]`,
      );
    }

    // MEDIUM / MASTER 对 EASY 的 95% 置信下界应稳定高于 50%。
    expect(mediumVsEasy.bootstrap95.lower, "MEDIUM 对 EASY 应显著强于 50%").toBeGreaterThan(0.5);
    expect(masterVsEasy.bootstrap95.lower, "MASTER 对 EASY 应显著强于 50%").toBeGreaterThan(0.5);

    // MASTER vs MEDIUM 当前差距在噪声内：只做“不显著更弱”的非劣回归保护，
    // 即置信区间包含 50%，且点估计不低于 45%。
    expect(masterVsMedium.rate, "MASTER 对 MEDIUM 不应明显弱于 MEDIUM").toBeGreaterThanOrEqual(0.45);
    expect(masterVsMedium.bootstrap95.upper, "MASTER 对 MEDIUM 的置信区间应覆盖 50%").toBeGreaterThanOrEqual(0.5);
  }, 240_000);

  it("整场模式：能跑到过 A 结束，且复式结果稳定复现", () => {
    const shortSeeds = seedList.slice(0, 2);
    const a: SimSeatConfig = { difficulty: "MASTER" };
    const b: SimSeatConfig = { difficulty: "EASY" };
    const first = shortSeeds.flatMap((seed) =>
      simulateDuplicate(a, b, seed, "full-match").map(({ aTeam, result }) => ({
        seed,
        aTeam,
        winnerTeam: result.winnerTeam,
        aborted: result.aborted,
        stopReason: result.stopReason,
        rounds: result.rounds.length,
        finalTeamLevels: result.finalTeamLevels,
      })),
    );
    const second = shortSeeds.flatMap((seed) =>
      simulateDuplicate(a, b, seed, "full-match").map(({ aTeam, result }) => ({
        seed,
        aTeam,
        winnerTeam: result.winnerTeam,
        aborted: result.aborted,
        stopReason: result.stopReason,
        rounds: result.rounds.length,
        finalTeamLevels: result.finalTeamLevels,
      })),
    );
    expect(second).toEqual(first);
    expect(first).toHaveLength(4);
    for (const r of first) {
      expect(r.aborted, "整场不应中止").toBe(false);
      expect(r.stopReason, "整场应以过 A 结束").toBe("passed-a");
      expect(r.winnerTeam, "整场应产生胜队").not.toBeNull();
      expect(r.rounds, "整场至少打一轮").toBeGreaterThan(0);
    }
  }, 120_000);
});
