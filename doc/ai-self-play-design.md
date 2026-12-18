# 掼蛋 AI 自我对弈训练设计方案（实施版）

本文将最初的设计方案沉淀为仓库内文档，实际落地进度见文末“实施状态”。

## 1. 现状与目标

当前 AI 是“公开信息观察 → 形势判断 → 启发式规则”的三档 Bot。旧的
`test/bot-benchmark.test.ts` 只跑单轮 160 局、只报点估计，`MASTER vs MEDIUM = 52.5%`
在统计上无法与 50% 区分。目标是把“改启发式靠感觉”升级为闭环：

```text
固定评测集 → 自对弈/复式对局 → 参数或模型更新 → 统计显著性验收 → 进入对手池
```

硬约束：所有 AI 只能读取 `BotObservation`（公开信息 + 自己的手牌）；训练与线上共用
`PlayCenterEngine` 和全部规则。

## 2. 评测协议

- 种子按 train / validation / holdout 严格隔离，holdout 不参与调参，只做发布门槛；
- 每个 seed 复式：候选坐 team0、team1 各跑一次，同一发牌抵消座位与首出偏差；
- 单轮用于快速迭代，整场（打到过 A）作为最终门槛；当前实测 MASTER vs MEDIUM 单轮 52.5%、
  整场 59.5%，因此整场是主口径；
- 指标：候选胜率（主）、平均升级分、平均轮数、中止数；
- 统计：Wilson 95% 区间 + 以 seed 为簇的配对 bootstrap 95%；
- 发布门槛示例：候选对当前冠军整场胜率 ≥55%，bootstrap 95% 下界 >50%，
  对 EASY/MEDIUM 锚点回归 ≤2 个百分点，p99 决策 ≤15ms，防作弊测试通过。

当前基线（holdout 1000 seeds，复式 2000 局/对阵）见 `tools/ai-arena/README.md`。

## 3. 分阶段训练路线

### 阶段 0：评测基础设施（已完成）

`tools/ai-arena` 提供无 UI、确定性、可复制的对弈场，支持 worker_threads 并行、
JSONL 对局记录、静态种子集与 baseline 报告。核心统计基准测试已改为输出置信区间。

### 阶段 1：启发式参数优化（已跑通，待验收）

将魔数集中到 `packages/play-center-core/src/bot-params.ts` 的 `BotParams`，
支持按座位 `EngineOptions.botParams` 覆盖；`tools/ai-arena` 的 `search` 用单亲进化策略
在 validation 上优化 MASTER 参数，对手池为 MASTER(0.7)+MEDIUM(0.3)；
搜索候选必须再跑 full-match validation 与 holdout 复核，未过门禁不入池。
搜索产物见 `tools/ai-arena/results/stage1-search.json`。

### 阶段 2：搜索教师 + 蒸馏（后续）

利用 `EngineOptions.onBotDecision` 采集决策级数据；PIMC 按公开信息构造未见牌池、
采样一致的对手手牌，用启发式 rollout 评估候选动作。搜索结果作为离线标签或 MASTER+，
再用轻量策略蒸馏回启发式/小模型。禁止用真实对手手牌生成学生标签。

### 阶段 3：策略/价值网络（后续，可选）

候选动作打分网络（输入严格来自 BotObservation、所有座位共享参数）+ 队伍价值头；
模仿搜索教师后用自对弈 PPO/league 微调，奖励以正式结算升级分为主；导出 ONNX/纯 TS
小模型，推理 ≤20ms，不可用时回退启发式。

## 4. 防过拟合与风险

- benchmark 过拟合 → holdout 隔离、整场口径、定期换测试集；
- 自对弈非传递性 → 对手池包含锚点与历史版本，不只打最新版；
- 信息泄漏 → 所有策略输入 BotObservation，保留“替换对手手牌决策不变”测试；
- 奖励作弊 → 只以正式结算为主奖励，监控炸弹效率/手数；
- 成本 → 先调参、再搜索教师、最后网络。

## 5. 实施状态（2026-12-18）

- [x] `BotParams` 提取，默认值保持历史行为（原核心测试全部通过）；
- [x] 确定性模拟器 `simulation.ts`，支持 single-round / full-match、复式、独立 Bot 随机源；
- [x] 统计基准测试（CI + 整场复现）；
- [x] `tools/ai-arena`（eval / baseline / search / generate-seeds）；
- [x] 冻结种子集与三档 baseline；
- [x] 阶段 1 搜索跑通并产出候选参数；holdout 整场复核：对旧 MASTER 90.5%、对 MEDIUM 93.8%（1000 seeds 复式，0 中止），见 `tools/ai-arena/results/stage1-report.md`；
- [x] 候选已提升为生产 MASTER 默认参数（`BOT_DIFFICULTY_PARAMS.MASTER`），并重跑 holdout baseline：整场 MASTER vs MEDIUM 93.8%、MASTER vs EASY 99.0%；旧基线保留在 `baseline-pre-stage1.json`；
- [ ] 阶段 2 搜索教师；阶段 3 网络。
