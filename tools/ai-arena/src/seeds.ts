import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

export interface SeedFile {
  name: string;
  description: string;
  generator: string;
  seeds: number[];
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

/** 按名称派生固定的 31 位种子（不含 0，兼容历史 seed % 4 首出逻辑） */
export function deriveSeed(name: string, index: number, salt: number): number {
  let h = (0x811c9dc5 ^ salt) >>> 0;
  for (let i = 0; i < name.length; i++) h = Math.imul(h ^ name.charCodeAt(i), 0x01000193) >>> 0;
  const v = mix32(h ^ Math.imul(index + 1, 0x9e3779b1));
  return (v % 0x7fffffff) + 1;
}

export function generateSeeds(name: string, count: number, salt: number, description?: string): SeedFile {
  const seen = new Set<number>();
  const seeds: number[] = [];
  let i = 0;
  while (seeds.length < count) {
    const s = deriveSeed(name, i++, salt);
    if (seen.has(s)) continue;
    seen.add(s);
    seeds.push(s);
  }
  return {
    name,
    description: description ?? `${name} 评测种子集（冻结）`,
    generator: `deriveSeed(name=${name}, salt=${salt})`,
    seeds,
  };
}

export async function loadSeeds(path: string): Promise<SeedFile> {
  const parsed = JSON.parse(await readFile(path, "utf8")) as SeedFile;
  if (!Array.isArray(parsed.seeds) || parsed.seeds.length === 0) throw new Error(`种子文件为空: ${path}`);
  for (const s of parsed.seeds) {
    if (!Number.isInteger(s) || s < 0 || s > 0x7fffffff) throw new Error(`非法种子 ${s} in ${path}`);
  }
  return parsed;
}

export async function writeSeedSets(dir: string): Promise<Record<string, string>> {
  // 三个集合独立盐值；修改集合内容必须显式 bump version，避免历史 baseline 对不上
  const specs: Array<{ name: string; count: number; salt: number; description: string }> = [
    { name: "train", count: 2000, salt: 0x51ed270b, description: "训练/自对弈采集用种子集（冻结）" },
    { name: "validation", count: 300, salt: 0x2f6e2b1, description: "参数搜索与迭代验证用种子集（冻结，不用于最终发布门槛）" },
    { name: "holdout", count: 1000, salt: 0x7a4d3c91, description: "最终发布门槛用 holdout 种子集（冻结，只用于验收，不参与调参）" },
  ];
  const out: Record<string, string> = {};
  for (const spec of specs) {
    const file = generateSeeds(spec.name, spec.count, spec.salt, spec.description);
    const path = resolve(dir, `${spec.name}.json`);
    await writeFile(path, JSON.stringify(file, null, 2) + "\n");
    out[spec.name] = path;
  }
  return out;
}
