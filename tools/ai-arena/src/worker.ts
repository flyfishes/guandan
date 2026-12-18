import { parentPort, workerData } from "node:worker_threads";
import type { ResolvedEvalJob } from "./config.js";
import { runSeedGames } from "./run.js";

interface WorkerInput {
  job: ResolvedEvalJob;
  seeds: number[];
}

const { job, seeds } = workerData as WorkerInput;
try {
  const records = [];
  let done = 0;
  for (const seed of seeds) {
    records.push(...runSeedGames(job, seed));
    done++;
    if (done % 5 === 0 || done === seeds.length) {
      parentPort?.postMessage({ type: "progress", done, total: seeds.length });
    }
  }
  parentPort?.postMessage({ type: "done", records });
} catch (err) {
  parentPort?.postMessage({
    type: "error",
    error: err instanceof Error ? `${err.stack ?? err.message}` : String(err),
  });
}
