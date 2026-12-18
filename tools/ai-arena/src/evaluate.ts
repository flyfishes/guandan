import { Worker } from "node:worker_threads";
import type { ResolvedEvalJob } from "./config.js";
import { loadSeeds } from "./seeds.js";
import { runSeeds } from "./run.js";
import { summarize } from "./stats.js";
import type { AggregateReport, GameRecord } from "./types.js";

export interface EvaluationResult {
  records: GameRecord[];
  report: AggregateReport;
}

function chunk<T>(items: readonly T[], parts: number): T[][] {
  const out: T[][] = Array.from({ length: parts }, () => []);
  items.forEach((item, i) => out[i % parts]!.push(item));
  return out.filter((p) => p.length > 0);
}

function runWorker(job: ResolvedEvalJob, seeds: number[], onProgress: (done: number) => void): Promise<GameRecord[]> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./worker.js", import.meta.url), {
      workerData: { job, seeds },
    });
    let settled = false;
    worker.on("message", (msg: { type: string; records?: GameRecord[]; error?: string; done?: number }) => {
      if (msg.type === "progress") {
        onProgress(msg.done ?? 0);
      } else if (msg.type === "done") {
        settled = true;
        resolve(msg.records ?? []);
        void worker.terminate();
      } else if (msg.type === "error") {
        settled = true;
        reject(new Error(msg.error ?? "worker 失败"));
        void worker.terminate();
      }
    });
    worker.on("error", (err) => {
      if (!settled) reject(err);
    });
    worker.on("exit", (code) => {
      if (!settled && code !== 0) reject(new Error(`worker 退出码 ${code}`));
    });
  });
}

export async function evaluateJob(
  job: ResolvedEvalJob,
  options: { seeds?: number[]; workers?: number; onProgress?: (done: number, total: number) => void } = {},
): Promise<EvaluationResult> {
  const seedFile = options.seeds ? null : await loadSeeds(job.seedsPath);
  const seeds = options.seeds ?? seedFile!.seeds;
  const workers = Math.max(1, Math.min(options.workers ?? job.workers ?? 1, seeds.length));
  let records: GameRecord[];

  if (workers <= 1) {
    records = runSeeds(job, seeds);
    options.onProgress?.(seeds.length, seeds.length);
  } else {
    const chunks = chunk(seeds, workers);
    const perWorkerDone = new Array<number>(chunks.length).fill(0);
    let lastReported = -1;
    const reportProgress = (): void => {
      if (!options.onProgress) return;
      const done = perWorkerDone.reduce((a, b) => a + b, 0);
      if (done !== lastReported) {
        lastReported = done;
        options.onProgress(done, seeds.length);
      }
    };
    const results = await Promise.all(
      chunks.map((part, i) =>
        runWorker(job, part, (done) => {
          perWorkerDone[i] = done;
          reportProgress();
        }),
      ),
    );
    records = results.flat();
  }

  records.sort((a, b) => a.seed - b.seed || a.runIndex - b.runIndex);
  const report = summarize(
    records,
    {
      jobName: job.name,
      mode: job.mode,
      aLabel: job.a.label,
      bLabel: job.b.label,
      duplicate: job.duplicate !== false,
    },
    job.bootstrapSamples ?? 2000,
  );
  return { records, report };
}
