# 阶段 1：MASTER 启发式参数搜索结果（2026-12-18）

## 结论摘要

- 在 validation 前 100 seeds 上，候选对 `MASTER(0.7)+MEDIUM(0.3)` 的加权单轮胜率从
  **50.9% 提升到 68.3%**（逐代 50.9 → 53.25 → 54.6 → 57.1 → 59.95 → 68.3）。
- 候选在 **holdout（1000 seeds，复式 2000 局/对阵，最终才使用）整场**复核：
  - vs MASTER：**90.5%**，配对 bootstrap 95% [89.3%, 91.8%]；
  - vs MEDIUM：**93.8%**，配对 bootstrap 95% [92.8%, 94.8%]；
  - 中止 0 局。
- validation 整场（300 seeds）vs MASTER：90.7% [88.3%, 93.0%]。
- 结果远高于门禁（≥55%），主要收益来自 `handControlValue` 由 35 降到 23.49：
  单独改这一项，validation 100 seeds 整场对 MASTER 已达 85.0%。说明旧 MASTER
  对手牌估值中的“控制牌”权重过高，倾向于死保大牌/级牌而导致节奏变慢。
  这只经 holdout 验证，未在 holdout 上调参。

## 搜索配置

见 `jobs/stage1-search.json`：
- 候选：MASTER + 参数覆盖；对手池 MASTER(0.7) + MEDIUM(0.3)；
- 单轮、复式；validation 前 100 seeds；5 代 × 16 候选；
- 接受阈值 +0.4pp；随机种子 20261218；
- 搜索只用 validation；holdout 在候选冻结后仅做最终验收。

## 有效参数变化（baseline → best）

| 参数 | baseline | best |
| --- | ---: | ---: |
| handControlValue | 35 | 23.4936 |
| handIsolatedSingleCost | 5 | 3.7228 |
| leadWeightCost | 0.5 | 0.4342 |
| pressureWeightBonus | 0.6 | 0.5649 |
| passDeltaLimit | -12 | -14.5457 |
| partnerPassMainWeight | 12 | 10 |
| partnerPassRemaining | 4 | 3 |
| endgameGroups | 2 | 1 |
| avoidPenalty | 120 | 153.4574 |
| partnerHeadLengthBonus | 1.5 | 1.3696 |

完整参数见 `stage1-best.params.json` 与 `stage1-search.json`。

## 消融（validation 100 seeds，整场 vs MASTER）

| 候选 | 胜率 |
| --- | ---: |
| 仅 handControlValue=23.49 | 85.0% |
| 仅 endgameGroups=1 | 56.5% |
| 全部 9 项 | 89.5% |

## 当前状态与建议

- 候选已通过“对当前冠军整场胜率 ≥55%、bootstrap 95% 下界 >50%”门禁，可以进入对手池。
- **尚未修改生产默认 MASTER 参数**，避免未经确认改变线上难度阶梯与历史基线。
  建议先确认是否把最佳参数集提升为新的 MASTER 默认值/独立预设，再更新 baseline。
- 下一步：把该参数集纳入对手池作为“历史冠军”，若提升为默认则重跑 holdout baseline；
  然后进入阶段 2（PIMC 搜索教师）。
