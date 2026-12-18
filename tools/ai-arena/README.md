# AI 离线对弈场（ai-arena）

掼蛋 AI 的自我对弈/自测训练基础设施，对应 **DECISIONS I91** 与设计方案第九条。
目标是先建立可信的评测与数据管线，再逐步做参数搜索、搜索教师和策略学习。

## 目录

```text
tools/ai-arena/
  src/
    cli.ts         命令行入口（generate-seeds / eval / baseline / search）
    config.ts      eval job 配置解析
    seeds.ts       冻结种子集生成与加载
    run.ts         单 seed 复式对局 → 对局记录
    worker.ts      worker_threads 工作线程
    evaluate.ts    并行调度 + 统计汇总
    stats.ts       Wilson 区间、按 seed 簇的配对 bootstrap
    search.ts      阶段 1：启发式参数进化搜索
  seeds/           train(2000) / validation(300) / holdout(1000) 冻结种子集
  jobs/            可复现的评测/搜索任务配置
  results/         baseline.json、搜索日志等实测产物
```

评测直接复用 `packages/play-center-core` 的 `PlayCenterEngine` 与全部规则，
不另写简化规则；AI 决策始终只接收 `BotObservation`（公开信息 + 自己手牌）。

## 构建

在仓库根目录执行：

```bash
pnpm build:ai          # 构建 core 与 ai-arena（tools 通过相对路径引用 core 的 dist）
```

如果只改了 core，也需要重新 `pnpm build:ai`，因为 ai-arena 引用的是 `dist`。

## 命令

### 1. 生成/确认冻结种子集

```bash
pnpm ai:seeds
```

- `train.json`：2000 seeds，留给以后自对弈数据采集；
- `validation.json`：300 seeds，用于参数搜索/迭代验证；
- `holdout.json`：1000 seeds，**只用于最终门槛验收，不参与调参**；
- 每个 seed 默认首出座位为 `seed % 4`；复式评测中同一 seed 下 A 分别坐 team0 与 team1。
- 种子生成算法与盐值固定，重复生成结果一致；若修改种子集合必须同步更新历史 baseline 说明。

### 2. 三档基线

```bash
pnpm ai:baseline -- --workers 32
```

默认对 holdout 的 1000 seeds 跑 3 个对阵（MASTER vs MEDIUM、MASTER vs EASY、MEDIUM vs EASY），
每个对阵 single-round + full-match 两种模式，复式后每个对阵 2000 局。实测产物：
`results/baseline.json`（约 8 分钟 / 32 workers）。

当前基线（2026-12-18，MASTER 已采用阶段 1 提升后的参数；holdout 1000 seeds，复式 2000 局/对阵）：

| 模式 | 对阵 | 胜率 | 95% 配对 bootstrap | 平均升级分差 |
| --- | --- | ---: | ---: | ---: |
| single-round | MASTER vs MEDIUM | 72.9% | [71.2%, 74.7%] | +0.88 |
| single-round | MASTER vs EASY | 78.8% | [77.0%, 80.5%] | +1.54 |
| single-round | MEDIUM vs EASY | 71.5% | [69.5%, 73.4%] | +1.30 |
| full-match | MASTER vs MEDIUM | 93.8% | [92.8%, 94.8%] | +10.30 |
| full-match | MASTER vs EASY | 99.0% | [98.6%, 99.4%] | +13.01 |
| full-match | MEDIUM vs EASY | 97.0% | [96.3%, 97.8%] | +10.98 |

阶段 1 之前（旧 MASTER 默认值）的基线保留在 `results/baseline-pre-stage1.json`：
单轮 MASTER vs MEDIUM 52.5%，整场 59.5%。旧 MASTER 的完整参数覆盖见
`results/legacy-master-v1.params.json`，可在 job 的 `b.params` 中显式传入复现。

说明：单轮会低估完整规则下的强度差异（旧 MASTER 单轮仅 52.5%、整场 59.5%），
因此**最终门槛必须以 full-match 为主**。

### 3. 任意两个策略对比

```bash
node tools/ai-arena/dist/cli.js eval \
  --job tools/ai-arena/jobs/master-vs-medium.holdout.json \
  --workers 32
```

job 配置（见 `jobs/*.json`）可指定 `a`/`b` 的难度与 `params` 覆盖、模式、种子文件、
`duplicate`、输出报告和 JSONL 路径。JSONL 每行是一局复式对局记录，包含逐轮结算、
双方升级分、步数、最终级别和中止原因，可直接用于后续训练数据管线。

### 4. 阶段 1：参数搜索

```bash
node tools/ai-arena/dist/cli.js search \
  --job tools/ai-arena/jobs/stage1-search.json \
  --workers 32
```

- 候选：MASTER 难度 + 参数覆盖；
- 对手池：MASTER（70%）+ MEDIUM（30%）；
- 搜索只用 `validation.json` 的前 100 seeds（复式 200 局/对手/候选）；
- 目标函数：对对手池的加权单轮胜率；
- 进化策略：单亲变异（每个参数以 18% 概率按 sigma×范围 扰动），每代 16 个候选，
  接受阈值 +0.4 个百分点；命中后放大 sigma，否则收缩；
- 结果写入 `results/stage1-search.json`（含 baseline、最佳参数与逐代历史）；
- job 的 `baseParams` 与对手池 `pool[].params` 显式固定了搜索时的旧 MASTER 参数，
  因此 MASTER 默认值后来提升后仍可用同一 job 复现历史搜索结果。

搜索只用于找候选参数；**是否真正变强必须再用 full-match validation 和 holdout 复核**，
不能拿搜索目标值当结论。

本次搜索结果（2026-12-18）：
- validation 前 100 seeds 加权单轮胜率 50.9% → 68.3%；
- 候选冻结后在 holdout 1000 seeds 整场复核：vs MASTER **90.5%** [89.3%, 91.8%]、
  vs MEDIUM **93.8%** [92.8%, 94.8%]，中止 0；
- 主要来源是 `handControlValue 35 → 23.49`（单独改动 validation 整场对 MASTER 85.0%）；
- 详细参数、消融与门禁结果见 `results/stage1-report.md`，参数见
  `results/stage1-best.params.json`，复核 job 见 `jobs/stage1-tuned-vs-*.holdout.json`。
- **已提升**：最佳参数已写入 `BOT_DIFFICULTY_PARAMS.MASTER`（生产默认 MASTER 使用新参数），
  并重跑 baseline 形成上表；提升前基线与旧 MASTER 参数分别保留在
  `results/baseline-pre-stage1.json`、`results/legacy-master-v1.params.json`。

## 统计口径

- 主指标：候选胜率（单轮 = 该轮胜队；整场 = 过 A 胜队）；
- 辅助指标：平均升级分、平均轮数、平均步数、中止局数；
- 置信区间：Wilson 95% + 以 seed 为簇的配对 bootstrap 95%（同一 seed 的两局复式
  以及整场多轮作为一个整体重采样）；
- 默认 bootstrapSamples=2000；搜索内部为了速度降为 200，不影响排序只用胜率点估计。

## 后续规划

1. 用搜索结果中的 `best.params` 建 full-match holdout 复核 job；未通过门禁就不入池。
2. 把 `params` 配置接入对手池/历史快照，形成多代对手池，避免只打当前版本导致策略循环。
3. 阶段 2：PIMC 确定性搜索教师，用 engine 的 `onBotDecision` 钩子采集决策级 JSONL。
4. 阶段 3：小型策略/价值网络（输入严格来自 `BotObservation`）与 league 自对弈训练。
