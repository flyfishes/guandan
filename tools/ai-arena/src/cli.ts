import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { BotDifficulty } from "./core.js";
import { loadJob, resolveJob, type EvalJob, type SideSpec } from "./config.js";
import { evaluateJob } from "./evaluate.js";
import { loadSeeds, writeSeedSets } from "./seeds.js";
import { runSearch } from "./search.js";
import type { AggregateReport, GameRecord } from "./types.js";

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_SEEDS = resolve(PACKAGE_ROOT, "seeds/holdout.json");
const DEFAULT_BASELINE_OUT = resolve(PACKAGE_ROOT, "results/baseline.json");

interface Args {
  _: string[];
  [key: string]: string | boolean | string[];
}

function parseArgs(argv: string[]): Args {
  const args: Args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        args[key] = true;
      } else {
        args[key] = next;
        i++;
      }
    } else {
      args._.push(a);
    }
  }
  return args;
}

function numArg(v: unknown, fallback: number): number {
  if (typeof v !== "string") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function pct(x: number): string {
  return `${(x * 100).toFixed(1)}%`;
}

function ciText(ci: { lower: number; upper: number }): string {
  return `[${pct(ci.lower)}, ${pct(ci.upper)}]`;
}

function printReport(r: AggregateReport): void {
  console.log(
    `[${r.mode}] ${r.aLabel} vs ${r.bLabel}: ${r.gameCount} 局 / ${r.seedCount} seeds` +
      ` | 胜率 ${pct(r.winRateA)} (Wilson95 ${ciText(r.winRate95Wilson)}, cluster bootstrap95 ${ciText(r.winRate95Bootstrap)})` +
      ` | 平均升级分 A=${r.avgGainA.toFixed(2)} B=${r.avgGainB.toFixed(2)}` +
      ` | 平均轮数 ${r.avgRoundsPerGame.toFixed(1)} | 中止 ${r.abortedGames}`,
  );
}

async function writeJson(path: string, data: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(data, null, 2) + "\n");
}

async function writeJsonl(path: string, records: readonly GameRecord[]): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, records.map((r) => JSON.stringify(r)).join("\n") + (records.length ? "\n" : ""));
}

function makeJob(
  name: string,
  mode: EvalJob["mode"],
  a: SideSpec,
  b: SideSpec,
  seedsPath: string,
  baseDir: string,
): EvalJob {
  return {
    name,
    seeds: seedsPath,
    mode,
    a,
    b,
    duplicate: true,
    workers: 1,
    output: undefined,
    jsonl: undefined,
  };
}

async function cmdEval(args: Args): Promise<void> {
  const jobPath = args.job;
  if (typeof jobPath !== "string") throw new Error("eval 需要 --job <path>");
  const job = await loadJob(resolve(jobPath));
  const workers = numArg(args.workers, job.workers ?? 1);
  const limit = typeof args.limit === "string" ? numArg(args.limit, 0) : 0;
  const seedFile = await loadSeeds(job.seedsPath);
  const seeds = limit > 0 ? seedFile.seeds.slice(0, limit) : seedFile.seeds;
  const outPath = typeof args.out === "string" ? resolve(args.out) : job.outputPath;
  const jsonlPath = typeof args.jsonl === "string" ? resolve(args.jsonl) : job.jsonlPath;

  const started = Date.now();
  let lastPrinted = -1;
  const { records, report } = await evaluateJob(job, {
    seeds,
    workers,
    onProgress: (done, total) => {
      const bucket = Math.floor((done / total) * 20);
      if (bucket !== lastPrinted) {
        lastPrinted = bucket;
        process.stderr.write(`  进度 ${done}/${total} seeds\n`);
      }
    },
  });
  printReport(report);
  console.log(`  用时 ${((Date.now() - started) / 1000).toFixed(1)}s`);

  const payload = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    job: {
      name: job.name,
      seedsFile: job.seedsPath,
      seedsName: seedFile.name,
      mode: job.mode,
      duplicate: job.duplicate !== false,
      a: job.a,
      b: job.b,
      workers,
      seedCount: seeds.length,
      maxRounds: job.maxRounds ?? null,
      maxStepsPerRound: job.maxStepsPerRound ?? null,
    },
    report,
  };
  if (outPath) {
    await writeJson(outPath, payload);
    console.log(`  结果已写入 ${outPath}`);
  }
  if (jsonlPath) {
    await writeJsonl(jsonlPath, records);
    console.log(`  对局记录已写入 ${jsonlPath} (${records.length} 行)`);
  }
}

const BASELINE_PAIRINGS: Array<{ a: BotDifficulty; b: BotDifficulty }> = [
  { a: "MASTER", b: "MEDIUM" },
  { a: "MASTER", b: "EASY" },
  { a: "MEDIUM", b: "EASY" },
];

async function cmdBaseline(args: Args): Promise<void> {
  const seedsPath = typeof args.seeds === "string" ? resolve(args.seeds) : DEFAULT_SEEDS;
  const outPath = typeof args.out === "string" ? resolve(args.out) : DEFAULT_BASELINE_OUT;
  const workers = numArg(args.workers, 16);
  const limit = typeof args.limit === "string" ? numArg(args.limit, 0) : 0;
  const modeArg = typeof args.mode === "string" ? args.mode : "both";
  const modes: EvalJob["mode"][] =
    modeArg === "both" ? ["single-round", "full-match"] : modeArg === "single-round" ? ["single-round"] : ["full-match"];
  const seedFile = await loadSeeds(seedsPath);
  const seeds = limit > 0 ? seedFile.seeds.slice(0, limit) : seedFile.seeds;

  const started = Date.now();
  const pairings: Array<{
    a: SideSpec;
    b: SideSpec;
    mode: EvalJob["mode"];
    report: AggregateReport;
  }> = [];

  for (const mode of modes) {
    for (const p of BASELINE_PAIRINGS) {
      const a: SideSpec = { label: p.a, difficulty: p.a };
      const b: SideSpec = { label: p.b, difficulty: p.b };
      const job = resolveJob(
        makeJob(`baseline:${mode}:${p.a}-vs-${p.b}`, mode, a, b, seedsPath, PACKAGE_ROOT),
        PACKAGE_ROOT,
      );
      process.stderr.write(`运行 baseline ${mode} ${p.a} vs ${p.b} ...\n`);
      let lastBucket = -1;
      const { report } = await evaluateJob(job, {
        seeds,
        workers,
        onProgress: (done, total) => {
          const bucket = Math.floor((done / total) * 10);
          if (bucket !== lastBucket) {
            lastBucket = bucket;
            process.stderr.write(`  ${p.a} vs ${p.b} (${mode}) ${done}/${total}\n`);
          }
        },
      });
      printReport(report);
      pairings.push({ a, b, mode, report });
    }
  }

  const payload = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    seedSet: { name: seedFile.name, file: seedsPath, totalAvailable: seedFile.seeds.length, used: seeds.length },
    workers,
    pairings,
    durationSeconds: (Date.now() - started) / 1000,
  };
  await writeJson(outPath, payload);
  console.log(`\n基线已写入 ${outPath}（${pairings.length} 个对阵，用时 ${((Date.now() - started) / 1000).toFixed(1)}s）`);
}

async function cmdSearch(args: Args): Promise<void> {
  const jobPath = args.job;
  if (typeof jobPath !== "string") throw new Error("search 需要 --job <path>");
  const workers = typeof args.workers === "string" ? numArg(args.workers, 0) : undefined;
  const limit = typeof args.limit === "string" ? numArg(args.limit, 0) : undefined;
  const generations = typeof args.generations === "string" ? numArg(args.generations, 0) : undefined;
  const population = typeof args.population === "string" ? numArg(args.population, 0) : undefined;
  const out = typeof args.out === "string" ? resolve(args.out) : undefined;
  await runSearch(resolve(jobPath), { workers, limit, outPath: out, generations, population });
}

async function cmdGenerateSeeds(args: Args): Promise<void> {
  const dir = typeof args.dir === "string" ? resolve(args.dir) : resolve(PACKAGE_ROOT, "seeds");
  const out = await writeSeedSets(dir);
  console.log(out);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  switch (cmd) {
    case "generate-seeds":
      await cmdGenerateSeeds(args);
      break;
    case "eval":
      await cmdEval(args);
      break;
    case "baseline":
      await cmdBaseline(args);
      break;
    case "search":
      await cmdSearch(args);
      break;
    default:
      console.log(
        [
          "用法: node dist/cli.js <command> [options]",
          "  generate-seeds [--dir <dir>]",
          "  eval --job <job.json> [--workers N] [--limit N] [--out report.json] [--jsonl games.jsonl]",
          "  baseline [--seeds holdout.json] [--workers N] [--mode both|single-round|full-match] [--limit N] [--out baseline.json]",
          "  search --job <search-job.json> [--workers N] [--limit N] [--out report.json]",
        ].join("\n"),
      );
      if (cmd) process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exitCode = 1;
});
