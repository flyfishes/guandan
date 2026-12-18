/**
 * 阶段 1：MASTER 启发式参数的进化搜索（DECISIONS I91）。
 *
 * 目标函数 = 候选参数（MASTER 难度）对对手池的加权单轮胜率。
 * 只在 validation 种子子集上搜索；holdout 不参与调参，只用于最终验收。
 * 为控制单个候选的评测成本，搜索阶段用 single-round；胜出参数再用整场/隐藏集复核。
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { BotDifficulty, BotParams, SimMode } from "./core.js";
import { DEFAULT_BOT_PARAMS, resolveBotParams, validateBotParams } from "./core.js";
import { resolveJob, type ResolvedEvalJob } from "./config.js";
import { evaluateJob } from "./evaluate.js";
import { loadSeeds } from "./seeds.js";

export interface SearchPoolEntry {
  label: string;
  difficulty: BotDifficulty;
  weight: number;
  /** 可选：给历史/锚点对手的显式参数覆盖（复现历史搜索用） */
  params?: Partial<BotParams>;
}

export interface SearchJobConfig {
  name: string;
  /** 种子文件；相对 search job 文件目录（通常 validation.json） */
  seeds: string;
  mode: SimMode;
  candidate: { label: string; difficulty: BotDifficulty };
  /** 搜索起点（缺省为当前 MASTER 默认参数）；复现历史搜索时显式传旧参数 */
  baseParams?: Partial<BotParams>;
  pool: SearchPoolEntry[];
  generations: number;
  population: number;
  /** 从种子文件开头取多少个 seed（复式后 ×2 局） */
  seedCount: number;
  workers: number;
  mutationRate?: number;
  initialSigma?: number;
  minImprovement?: number;
  randomSeed?: number;
  bootstrapSamples?: number;
  output?: string;
}

interface ParamSpec {
  min: number;
  max: number;
  integer?: boolean;
}

/** 可搜索参数及安全范围（不包含难度相关随机性与结构性规则） */
export const SEARCH_SPACE: Partial<Record<keyof BotParams, ParamSpec>> = {
  handBombValue: { min: 60, max: 140 },
  handControlValue: { min: 20, max: 55 },
  handTurnCost: { min: 6, max: 20 },
  handIsolatedSingleCost: { min: 1, max: 10 },
  followWeightCost: { min: 0.2, max: 0.9 },
  leadWeightCost: { min: 0.2, max: 0.9 },
  pressureWeightBonus: { min: 0.2, max: 1.0 },
  passDeltaLimit: { min: -25, max: -5 },
  partnerFollowMinDelta: { min: -5, max: 5 },
  partnerPassMainWeight: { min: 10, max: 15, integer: true },
  partnerPassRemaining: { min: 2, max: 6, integer: true },
  partnerFeedMaxRemaining: { min: 1, max: 4, integer: true },
  feedBonus: { min: 10, max: 60 },
  bombLeadPenalty: { min: 40, max: 120 },
  bombOpponentRemaining: { min: 2, max: 6, integer: true },
  bombLongPatternMinLength: { min: 5, max: 7, integer: true },
  bombFinishGroups: { min: 1, max: 2, integer: true },
  endgameGroups: { min: 1, max: 3, integer: true },
  avoidPenalty: { min: 60, max: 200 },
  avoidSingleWeightBonus: { min: 0.2, max: 1.0 },
  partnerHeadLengthBonus: { min: 0.5, max: 3 },
  emergencyRemaining: { min: 1, max: 3, integer: true },
  pressureRemaining: { min: 3, max: 6, integer: true },
};

type SearchParams = Partial<BotParams>;

function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function gaussian(rng: () => number): number {
  const u1 = Math.max(rng(), Number.EPSILON);
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

function baselineParams(overrides?: Partial<BotParams>): SearchParams {
  const resolved = resolveBotParams("MASTER", overrides);
  const out: SearchParams = {};
  for (const key of Object.keys(SEARCH_SPACE) as Array<keyof BotParams>) {
    out[key] = resolved[key];
  }
  return out;
}

function mutate(
  base: SearchParams,
  sigma: number,
  rng: () => number,
  mutationRate: number,
): SearchParams {
  const child: SearchParams = { ...base };
  const keys = Object.keys(SEARCH_SPACE) as Array<keyof BotParams>;
  let changed = 0;
  for (const key of keys) {
    if (rng() >= mutationRate) continue;
    const spec = SEARCH_SPACE[key]!;
    const range = spec.max - spec.min;
    const prev = child[key] as number;
    let next = prev + gaussian(rng) * sigma * range;
    next = Math.min(spec.max, Math.max(spec.min, next));
    if (spec.integer) next = Math.round(next);
    if (next !== prev) changed++;
    child[key] = next;
  }
  if (changed === 0) {
    // 至少变异一个参数，避免重复评估同一个体
    const key = keys[Math.floor(rng() * keys.length)]!;
    const spec = SEARCH_SPACE[key]!;
    const direction = rng() < 0.5 ? -1 : 1;
    let next = (child[key] as number) + direction * Math.max(spec.integer ? 1 : 0.05, sigma * (spec.max - spec.min));
    next = Math.min(spec.max, Math.max(spec.min, next));
    if (spec.integer) next = Math.round(next);
    child[key] = next;
  }
  return child;
}

function paramsKey(params: SearchParams): string {
  const keys = Object.keys(SEARCH_SPACE).sort();
  return JSON.stringify(keys.map((k) => [k, params[k as keyof BotParams]]));
}

interface CandidateResult {
  params: SearchParams;
  score: number;
  opponents: Array<{ label: string; difficulty: BotDifficulty; weight: number; winRate: number; games: number }>;
}

interface SearchContext {
  job: SearchJobConfig;
  baseDir: string;
  seeds: number[];
  workers: number;
}

async function evaluateCandidate(
  ctx: SearchContext,
  params: SearchParams,
  evaluateSeeds = ctx.seeds,
): Promise<CandidateResult> {
  const opponents: CandidateResult["opponents"] = [];
  let weighted = 0;
  let weightSum = 0;
  for (const entry of ctx.job.pool) {
    const evalJob = resolveJob(
      {
        name: `${ctx.job.name}:candidate-vs-${entry.label}`,
        seeds: ctx.job.seeds,
        mode: ctx.job.mode,
        a: { label: ctx.job.candidate.label, difficulty: ctx.job.candidate.difficulty, params },
        b: entry.params
          ? { label: entry.label, difficulty: entry.difficulty, params: entry.params }
          : { label: entry.label, difficulty: entry.difficulty },
        duplicate: true,
        workers: ctx.workers,
        bootstrapSamples: ctx.job.bootstrapSamples ?? 200,
      },
      ctx.baseDir,
    );
    const { report } = await evaluateJob(evalJob, { seeds: evaluateSeeds, workers: ctx.workers });
    opponents.push({
      label: entry.label,
      difficulty: entry.difficulty,
      weight: entry.weight,
      winRate: report.winRateA,
      games: report.gameCount,
    });
    weighted += entry.weight * report.winRateA;
    weightSum += entry.weight;
  }
  return {
    params,
    score: weightSum > 0 ? weighted / weightSum : 0,
    opponents,
  };
}

export interface SearchResult {
  schemaVersion: number;
  generatedAt: string;
  job: SearchJobConfig;
  seedCountUsed: number;
  baseline: CandidateResult;
  best: CandidateResult;
  generations: Array<{
    generation: number;
    sigma: number;
    evaluations: number;
    bestInGeneration: CandidateResult;
    accepted: boolean;
    bestScore: number;
  }>;
  durationSeconds: number;
}

export async function runSearch(
  jobPath: string,
  options: { workers?: number; limit?: number; outPath?: string; generations?: number; population?: number } = {},
): Promise<SearchResult> {
  const { readFile } = await import("node:fs/promises");
  const job = JSON.parse(await readFile(jobPath, "utf8")) as SearchJobConfig;
  const baseDir = dirname(resolve(jobPath));
  const seedFile = await loadSeeds(resolve(baseDir, job.seeds));
  const seedCount = options.limit ?? job.seedCount;
  const seeds = seedFile.seeds.slice(0, seedCount);
  const workers = options.workers ?? job.workers;
  const generations = options.generations ?? job.generations;
  const population = options.population ?? job.population;
  const mutationRate = job.mutationRate ?? 0.18;
  const rng = lcg(job.randomSeed ?? 20261218);
  let sigma = job.initialSigma ?? 0.12;
  const minImprovement = job.minImprovement ?? 0.004;
  const ctx: SearchContext = { job, baseDir, seeds, workers };

  const started = Date.now();
  const cache = new Map<string, CandidateResult>();
  const evalCached = async (params: SearchParams): Promise<CandidateResult> => {
    const key = paramsKey(params);
    const hit = cache.get(key);
    if (hit) return hit;
    const r = await evaluateCandidate(ctx, params);
    cache.set(key, r);
    return r;
  };

  const baselineResult = await evalCached(baselineParams(job.baseParams));
  let best = baselineResult;
  console.log(
    `search baseline score=${best.score.toFixed(4)} ` +
      best.opponents.map((o) => `${o.label}=${(o.winRate * 100).toFixed(1)}%`).join(" "),
  );

  const history: SearchResult["generations"] = [];
  for (let gen = 1; gen <= generations; gen++) {
    const candidates: SearchParams[] = [];
    const seen = new Set<string>();
    while (candidates.length < population) {
      const child = mutate(best.params, sigma, rng, mutationRate);
      const key = paramsKey(child);
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push(child);
    }
    let bestGen: CandidateResult | null = null;
    for (let i = 0; i < candidates.length; i++) {
      const r = await evalCached(candidates[i]!);
      if (!bestGen || r.score > bestGen.score) bestGen = r;
    }
    const genBest = bestGen!;
    const accepted = genBest.score > best.score + minImprovement;
    if (accepted) {
      best = genBest;
      sigma = Math.min(0.25, sigma * 1.15);
    } else {
      sigma = Math.max(0.02, sigma * 0.8);
    }
    history.push({
      generation: gen,
      sigma,
      evaluations: candidates.length,
      bestInGeneration: genBest,
      accepted,
      bestScore: best.score,
    });
    console.log(
      `gen ${gen}/${generations} sigma=${sigma.toFixed(3)} bestGen=${genBest.score.toFixed(4)} ` +
        `best=${best.score.toFixed(4)} ${accepted ? "ACCEPT" : "reject"} ` +
        genBest.opponents.map((o) => `${o.label}=${(o.winRate * 100).toFixed(1)}%`).join(" "),
    );
  }

  const result: SearchResult = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    job,
    seedCountUsed: seeds.length,
    baseline: baselineResult,
    best,
    generations: history,
    durationSeconds: (Date.now() - started) / 1000,
  };
  const outPath = options.outPath ?? (job.output ? resolve(baseDir, job.output) : null);
  if (outPath) {
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, JSON.stringify(result, null, 2) + "\n");
    console.log(`search 结果已写入 ${outPath}`);
  }
  return result;
}

export { validateBotParams, DEFAULT_BOT_PARAMS };
