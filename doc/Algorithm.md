# 掼蛋核心引擎核心算法设计方案

掼蛋核心引擎（**Play Center**）的核心算法设计方案，涵盖**扑克牌数据结构建模、含红桃“逢人配”的牌型识别与最高优先级判定算法、大小比较规则，以及 AI 模拟玩家（Bot）的手牌拆解与决策树算法**。

引擎只在 **Server Host** 或 **Client Host** 上运行，是全局唯一权威；Peer 端不运行本引擎，只渲染脱敏视图并发送操作请求。

## 一、 扑克牌编码与数据结构建模

为了保证在服务端容器与移动端客户端（原生子线程 / WebView Worker）中实现毫秒级运算，采用**位运算友好型整数编码**表示每张牌。

### 1. 单张牌结构定义

两副牌共 108 张，每张牌用一个对象或 16 位整数表示：

- **花色（Suit）**：`0 = 方片(♦)`，`1 = 梅花(♣)`，`2 = 红桃(♥)`，`3 = 黑桃(♠)`，`4 = 王(Joker)`
- **基础点数（Rank）**：`2..13` 对应 `2..K`，`14 = A`，`15 = 小王`，`16 = 大王`
- **当前逻辑权重（Weight）**：根据当前局所打的“级牌”（设为 `levelRank`，范围 `2..14`）动态计算：

  - 大王：`17`
  - 小王：`16`
  - 当前级牌（`rank == levelRank`）：`15`（所有普通点数 `> levelRank` 的牌权重保持 `rank` 不变，自然落于 `15` 之下）
  - 其余普通牌：`weight = rank`（范围 `2..14`）
- **逢人配标记（isWild）**：`suit == 2 && rank == levelRank`（即红桃级牌）。

> **说明**：权重只用于单张、对子、三张、三带二（三张部分）与炸弹之间的大小比较；顺子、连对、钢板与同花顺一律使用**自然点数**比较，不受当前级牌影响。

## 二、 含“逢人配（百搭牌）”的牌型识别算法

玩家选出一组牌（数量 N ∈ [1, 10]，其中包含 W 张逢人配，W ∈ {0, 1, 2}，以及 N − W 张非百搭牌）。由于同花顺和炸弹的压制力远高于常规牌型，算法必须遵循“最大牌力优先原则（Greedy Max-Rank Evaluation）”。

### 1. 牌型枚举与优先级权重（TypePriority）

```text
9: 天王炸 (KING_BOMB, 四张王)
8: 八炸及以上 (BOMB_8_PLUS, 8 ~ 10 张)
7: 七炸 (BOMB_7)
6: 六炸 (BOMB_6)
5: 同花顺 (STRAIGHT_FLUSH, 固定 5 张)
4: 五炸 (BOMB_5)
3: 四炸 (BOMB_4)
2: 常规牌型 (SINGLE, PAIR, TRIPLE, FULL_HOUSE, STRAIGHT, TRIPLE_PAIR, STEEL_PLATE)
0: 非法牌型 (INVALID)
```

### 2. 炸弹张数上限

两副牌中同一普通点数共有 8 张，加上 2 张逢人配，**炸弹最大为 10 张**。因此：

- 8 张炸弹可以是 8 张同点普通牌，也可以是 6/7 张同点普通牌 + 逢人配；
- 9 张、10 张炸弹必须借助逢人配；
- 张数比较规则统一为“张数多者大”，因此 `BOMB_8_PLUS` 内部按 `length` 降序比较，再比较点数权重。

### 3. 核心识别流程（伪代码实现）

当玩家提交一组牌 `cards` 时，识别引擎按以下顺序短路匹配：

```ts
interface HandPattern {
  type: PatternType;             // 牌型枚举
  mainWeight: number;            // 用于同类型比较的主权重
  length: number;                // 总张数
  substitutedCards?: Card[];     // 逢人配实际充当的牌（用于 UI 展示角标提示）
}

function evaluateHand(cards: Card[], levelRank: number): HandPattern {
  const n = cards.length;
  if (n === 0) return { type: PatternType.INVALID, mainWeight: 0, length: 0 };

  // 1. 统计大小王数量（逢人配不能替代大小王）
  const jokers = cards.filter(c => c.suit === 4);
  if (jokers.length === 4 && n === 4) {
    return { type: PatternType.KING_BOMB, mainWeight: 999, length: 4 };
  }
  // 含有王的牌型只能是：单王、一对大王、一对小王、天王炸
  // 三带二所带的对子不能是大小王，因此 3+2 张含王的组合一律非法
  if (jokers.length > 0) {
    if (n === 1) return { type: PatternType.SINGLE, mainWeight: jokers[0].weight, length: 1 };
    if (n === 2 && jokers[0].rank === jokers[1].rank) {
      return { type: PatternType.PAIR, mainWeight: jokers[0].weight, length: 2 };
    }
    return { type: PatternType.INVALID, mainWeight: 0, length: n };
  }

  // 2. 分离逢人配（wilds）与普通牌（normals）
  const wilds = cards.filter(c => c.isWild);
  const normals = cards.filter(c => !c.isWild);
  const wCount = wilds.length;

  // 若全为逢人配（1 张或 2 张红桃级牌）
  if (normals.length === 0) {
    return {
      type: n === 1 ? PatternType.SINGLE : PatternType.PAIR,
      mainWeight: 15, // 级牌权重
      length: n
    };
  }

  // 3. 优先判定：N 张炸弹 (4 <= n <= 10)
  // 条件：所有普通牌的点数（rank）完全相同，且总张数不超过 10
  const uniqueNormalRanks = new Set(normals.map(c => c.rank));
  if (n >= 4 && n <= 10 && uniqueNormalRanks.size === 1) {
    return {
      type: getBombTypeByCount(n),      // 4->BOMB_4, 5->BOMB_5, ..., >=8->BOMB_8_PLUS
      mainWeight: normals[0].weight,    // 炸弹比大小时，级牌权重 15 > A(14)
      length: n
    };
  }

  // 4. 次优先判定：同花顺（固定 5 张）
  if (n === 5) {
    const sfResult = checkStraightFlush(normals, wCount);
    if (sfResult.valid) {
      return { type: PatternType.STRAIGHT_FLUSH, mainWeight: sfResult.maxPoint, length: 5 };
    }
  }

  // 5. 常规牌型判定（按张数分支）
  switch (n) {
    case 1:
      return { type: PatternType.SINGLE, mainWeight: normals[0].weight, length: 1 };
    case 2:
      if (uniqueNormalRanks.size === 1) {
        return { type: PatternType.PAIR, mainWeight: normals[0].weight, length: 2 };
      }
      break;
    case 3:
      if (uniqueNormalRanks.size === 1) {
        return { type: PatternType.TRIPLE, mainWeight: normals[0].weight, length: 3 };
      }
      break;
    case 5:
      // 5 张常规牌型只有两种可能：顺子 或 三带二
      const straightRes = checkStraight(normals, wCount);
      if (straightRes.valid) {
        return { type: PatternType.STRAIGHT, mainWeight: straightRes.maxPoint, length: 5 };
      }
      const fullHouseRes = checkFullHouse(normals, wCount);
      if (fullHouseRes.valid) {
        return { type: PatternType.FULL_HOUSE, mainWeight: fullHouseRes.tripleWeight, length: 5 };
      }
      break;
    case 6:
      // 6 张常规牌型只有两种可能：钢板（2 组三张）或 三连对（3 对）
      const steelPlateRes = checkSteelPlate(normals, wCount);
      if (steelPlateRes.valid) {
        return { type: PatternType.STEEL_PLATE, mainWeight: steelPlateRes.maxWeight, length: 6 };
      }
      const triplePairRes = checkTriplePair(normals, wCount);
      if (triplePairRes.valid) {
        return { type: PatternType.TRIPLE_PAIR, mainWeight: triplePairRes.maxWeight, length: 6 };
      }
      break;
  }

  return { type: PatternType.INVALID, mainWeight: 0, length: n };
}
```

> **与“最大牌力优先”的关系**：以上流程对同一组牌只返回**一种**解释。当玩家选中的牌存在两种以上合法解释（例如 `555 + 逢人配` 既是四炸，也可视为三带二的一部分）时，识别顺序固定为“炸弹 > 同花顺 > 常规牌型”，保证结果确定。若玩家希望按非常规牌型出牌，必须调整所选牌张，而不是依赖牌型切换。

### 4. 顺子与连号牌型的百搭填补算法（处理 `A-2-3-4-5` 双重身份）

在掼蛋中，顺子（5 张）、连对（3 连对）、钢板（2 连三）均使用**自然点数**，而不受当前“打几”的影响。A 在这三类牌型中可作为最小点数 1 使用，此时 A 所在的顺子是最小的顺子。

```ts
function checkStraight(normals: Card[], wCount: number): { valid: boolean; maxPoint: number } {
  // 检查普通牌是否有重复点数
  const ranks = normals.map(c => c.rank);
  if (new Set(ranks).size !== ranks.length) return { valid: false, maxPoint: 0 };

  // 定义所有合法的 5 张顺子窗口（从大到小遍历，确保逢人配优先向高位补齐，
  // 例如 4-5-6-7 + 配 识别为 4-5-6-7-8 而非 3-4-5-6-7）
  // 窗口：10JQKA 最大，A2345 最小（A 作 1，最大点数记为 5）
  const windows: Array<{ seq: number[]; maxPoint: number }> = [
    { seq: [10, 11, 12, 13, 14], maxPoint: 14 },  // 10-J-Q-K-A
    { seq: [9, 10, 11, 12, 13],  maxPoint: 13 },
    { seq: [8, 9, 10, 11, 12],   maxPoint: 12 },
    { seq: [7, 8, 9, 10, 11],    maxPoint: 11 },
    { seq: [6, 7, 8, 9, 10],     maxPoint: 10 },
    { seq: [5, 6, 7, 8, 9],      maxPoint: 9 },
    { seq: [4, 5, 6, 7, 8],      maxPoint: 8 },
    { seq: [3,  4, 5, 6, 7],     maxPoint: 7 },
    { seq: [2, 3, 4, 5, 6],      maxPoint: 6 },
    { seq: [14, 2, 3, 4, 5],     maxPoint: 5 },   // A-2-3-4-5
  ];

  for (const w of windows) {
    const allInWindow = ranks.every(r => w.seq.includes(r));
    if (allInWindow && ranks.length + wCount === 5) {
      return { valid: true, maxPoint: w.maxPoint };
    }
  }
  return { valid: false, maxPoint: 0 };
}
```

- **同花顺校验 (`checkStraightFlush`)**：在 `checkStraight` 基础上增加前置条件 `new Set(normals.map(c => c.suit)).size === 1`。逢人配本身是红桃，但可以充当任意花色，因此同花顺中的逢人配不受花色限制。
- **连对 (`checkTriplePair`) 与钢板 (`checkSteelPlate`)**：同理滑动窗口 `[start, start+1, start+2]`（连对）与 `[start, start+1]`（钢板），统计每个槽位缺失的张数总和 Δ，若 Δ == wCount 即合法，且从高位窗口向下遍历自动获取最大组合。A 同样可作为最小点数参与 `AA-22-33` 与 `AAA-222`。

### 5. 三带二校验（`checkFullHouse`）

- 三带二的“对子”必须是两张点数相同的普通牌，**不能是一对大王或一对小王**。
- 当一组 5 张牌中含王时，直接判定非法（见步骤 1）。
- 对子可以借助逢人配凑成（例如 `♠5 ♣5 ♥逢人配` 作为三张，配 `♠9 ♣9` 作为对子）。
- 比较大小时只比较“三张”部分的权重。

## 三、 牌型压制比较算法 (`canBeat`)

判断当前出牌 `curr` 能否管住桌面上一手有效牌 `prev`：

```ts
function canBeat(curr: HandPattern, prev: HandPattern): boolean {
  if (curr.type === PatternType.INVALID) return false;
  if (!prev || prev.type === PatternType.INVALID) return true; // 自由出牌权

  const currPriority = getTypePriority(curr.type);
  const prevPriority = getTypePriority(prev.type);

  // 1. 双方任一方为炸弹（priority >= 3）
  if (currPriority >= 3 || prevPriority >= 3) {
    if (currPriority !== prevPriority) {
      return currPriority > prevPriority; // 炸弹等级高者胜（如同花顺 > 五炸，六炸 > 同花顺）
    }
    // 八炸及以上：张数多者胜
    if (curr.type === PatternType.BOMB_8_PLUS && curr.length !== prev.length) {
      return curr.length > prev.length;
    }
    // 同等级炸弹比点数权重
    return curr.mainWeight > prev.mainWeight;
  }

  // 2. 双方均为常规牌型：必须类型完全一致，且张数相同
  if (curr.type !== prev.type || curr.length !== prev.length) {
    return false;
  }
  return curr.mainWeight > prev.mainWeight;
}
```

> 常规牌型比较统一使用 `type` 字段，不再引入单独的 `subType`。

## 四、 AI 模拟玩家（Bot）核心决策算法

Play Center 内置的 Bot 引擎分为“手牌拆解评估（Hand Decomposition）”与“局势战术决策（Tactical Decision）”两个阶段，支撑初级、进阶、大师三档难度。Bot 引擎只在 Host 上运行。

### 1. 手牌最优拆解算法（最小轮次与净胜力模型）

AI 拿到 27 张牌后，首先通过回溯搜索（Branch & Bound）将手牌拆分为若干个独立出牌单元，目标是使**总出牌轮次（Turns）最少**且**炸弹/控制牌（大王、小王、级牌）最多**。

- **拆牌优先级**：

  1. 提取**天王炸**与**6 炸及以上**（绝对不拆）。
  2. 提取**同花顺**与**4/5 炸**（仅在能组成更高价值组合时才考虑重排）。
  3. 贪心提取**钢板**、**三连对**、**顺子**（尽量减少孤立单张的产生）。
  4. 合并剩余牌为**三带二**、**三张**、**对子**与**单张**。
- **逢人配分配评估**：若手中持有逢人配，枚举其所有可能加入的组合（凑炸弹、补同花顺、补钢板/顺子），计算每种方案后的手牌总估值：

  Score = 100 × N_bomb + 35 × N_control − 12 × N_turns − 5 × N_isolated_singles

  选取 Score 最高的拆牌方案作为当前基准手牌结构。

### 2. 出牌与配合决策树（支持三档难度切换）

#### A. 主动领牌阶段（Free Lead，拥有出牌权）

1. **残局冲刺判断**：若自身剩余手牌 ≤ 2 轮即可出完，直接按“先打小牌型、留绝对大牌收尾”的顺序全速冲刺。
2. **队友信号响应（进阶/大师 AI）**：

   - 若队友上一轮刚刚打出某牌型（如单张或对子）并报“剩 1~3 张”，大师 AI 优先打出对应牌型的**最小牌**进行“送牌”。
   - 若自身牌力极弱（预计难以走头游），大师 AI 主动出**中低位对子或顺子**消耗对手大牌，为队友创造接风机会。
3. **常规出牌**：从拆牌列表中选择权重最低的非炸弹牌型打出（优先清理孤立单张与低位三带二）。

#### B. 跟牌压制阶段（Follow Lead，需要管住上家）

1. **队友出牌判断（不顶队友原则）**：

   - 若当前桌面最大牌（`lastValidPlay`）属于**队友**：

     - 初级 AI：随机 50% 概率过牌，50% 概率继续压制。
     - 进阶/大师 AI：若队友出牌权重 ≥ K 或队友剩余牌数 ≤ 5 张，**直接选择 Pass（顺牌）**；仅当队友打出极小单张/对子且自身有顺牌需求时，才用中等牌接牌。
2. **对手出牌压制**：

   - 从拆牌结构中检索能管住 `lastValidPlay` 的**同类型最小组合**。
   - **炸弹使用阈值（防乱炸）**：仅在满足以下任一条件时才动用炸弹：

     - 炸完后自己能直接出完或仅剩 1 轮牌；
     - 对手剩余牌数 ≤ 4 张（防止对手走头游或双下）；
     - 对手打出顺子/钢板等长牌型，且我方队友明显接不住。
3. **大师 AI 记牌器修正**：

   - 实时维护一个按**权重 2..17** 索引的剩余牌计数表 `unseenCards[weight]`（数组长度 16，下标 0 与 1 不使用，或直接以 `Map<weight, count>` 实现），扣除已出明牌与自己手牌。当 `unseenCards[17] == 0`（大王已出完）时，小王自动升级为全场最大单张，AI 据此大胆拆牌夺取控场权。

### 3. 智能进贡与还贡算法

- **进贡算法**：过滤掉所有 `isWild == true` 的牌，按 `weight` 降序排列手牌，直接取 `cards[0]`（若有多张同权重最大牌，优先选不破坏炸弹或同花顺的那一张）。进贡牌必须是手中最大的合法牌，否则按犯规处理。
- **还贡算法**：
  1. 优先在 `rank <= 10` 且 `isWild == false` 的牌中选择。红桃级牌（逢人配）不可还；普通级牌（牌点 ≤ 10 时）可以还。
  2. 依次模拟移除每张候选牌后重新计算手牌总估值 Score，选择**移除后 Score 下降最少**的一张牌还给对方（优先还掉孤立的 3~6 小单张，绝不拆散顺子或三带二）。
  3. **兜底规则**：若全手牌均大于 10（即没有任何 `rank <= 10` 的非逢人配牌），则还手中**权重最小**的牌（可以是级牌、小王或大王）。

## 五、 算法性能与安全指标

| **指标维度** | **设计目标** | **实现保障** |
| --- | --- | --- |
| **牌型识别耗时** | < 0.5 ms / 次 | 全整数数组与预设滑动窗口匹配，零正则表达式与深层递归 |
| **AI 单步决策耗时** | < 15 ms（含记牌推演） | 剪枝回溯拆牌 + 缓存手牌估值，独立 Web Worker / 子线程执行，绝不阻塞 UI 60fps 渲染 |
| **Peer 端信息隔离** | Peer 视图不含他人手牌 | Host 按“玩家视角”生成脱敏快照与事件；Peer 端不持有其余玩家手牌明文 |
| **Client Host 可信度** | 不承诺防作弊 | Client Host 模式被定义为不可信模式，仅默认用于休闲局；比赛局使用需运营开关显式开启（详见《prd.md》2.1 节） |
