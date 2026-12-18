import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import type { BotDifficulty, BotParams, SimMode } from "./core.js";
import { validateBotParams } from "./core.js";

export interface SideSpec {
  label: string;
  difficulty: BotDifficulty;
  params?: Partial<BotParams>;
}

export interface EvalJob {
  name: string;
  /** 种子集合文件路径；相对 job 文件所在目录 */
  seeds: string;
  mode: SimMode;
  a: SideSpec;
  b: SideSpec;
  /** 默认 true：同一副牌 A 分别坐 team0 / team1 */
  duplicate?: boolean;
  workers?: number;
  maxRounds?: number;
  maxStepsPerRound?: number;
  bootstrapSamples?: number;
  /** 结果 JSON 路径；相对 job 文件所在目录 */
  output?: string;
  /** 每局记录 JSONL 路径；相对 job 文件所在目录 */
  jsonl?: string;
}

export interface ResolvedEvalJob extends EvalJob {
  baseDir: string;
  seedsPath: string;
  outputPath: string | null;
  jsonlPath: string | null;
}

function resolveFrom(baseDir: string, p: string | undefined): string | null {
  if (!p) return null;
  return isAbsolute(p) ? p : resolve(baseDir, p);
}

export function resolveJob(job: EvalJob, baseDir: string): ResolvedEvalJob {
  if (job.a.params) validateBotParams(job.a.params);
  if (job.b.params) validateBotParams(job.b.params);
  return {
    ...job,
    baseDir,
    seedsPath: resolveFrom(baseDir, job.seeds)!,
    outputPath: resolveFrom(baseDir, job.output),
    jsonlPath: resolveFrom(baseDir, job.jsonl),
  };
}

export async function loadJob(jobPath: string): Promise<ResolvedEvalJob> {
  const raw = await readFile(jobPath, "utf8");
  const job = JSON.parse(raw) as EvalJob;
  if (!job.name || !job.seeds || !job.a || !job.b || !job.mode) {
    throw new Error(`job 缺少必填字段: ${jobPath}`);
  }
  return resolveJob(job, dirname(resolve(jobPath)));
}
