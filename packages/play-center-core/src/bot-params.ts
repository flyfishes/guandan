/**
 * AI 启发式可调参数（DECISIONS I91）。
 *
 * 决策逻辑中的魔数集中到这里，默认值必须与历史实现保持完全一致；
 * 这样既便于单元测试锁定行为，也便于离线参数搜索（tools/ai-arena）只改配置不改代码。
 */
import type { BotDifficulty } from "./types.js";

export interface BotParams {
  // ---- 手牌估值（evaluateHandScore）----
  handBombValue: number;
  handControlValue: number;
  handTurnCost: number;
  handIsolatedSingleCost: number;

  // ---- 跟牌通用 ----
  /** 非紧迫时允许的手牌结构损失上限（delta 低于此值则过牌） */
  passDeltaLimit: number;
  /** 跟对手牌时每点牌权消耗的扣分（MEDIUM/MASTER 不同） */
  followWeightCost: number;
  /** 对手剩牌进入压力区后，对牌权消耗的反向补偿系数 */
  pressureWeightBonus: number;
  /** 对手剩牌 ≤ 此值视为紧急（用最大非炸弹/炸弹压制） */
  emergencyRemaining: number;
  /** 对手剩牌 ≤ 此值视为压力（放宽跟牌与炸弹条件） */
  pressureRemaining: number;
  /** 跟队友时，队友出牌主权重 ≥ 此值则不顶 */
  partnerPassMainWeight: number;
  /** 跟队友时，队友剩牌 ≤ 此值则直接过牌 */
  partnerPassRemaining: number;
  /** 跟队友时允许的最小结构变化（< 此值不接） */
  partnerFollowMinDelta: number;

  // ---- 炸弹 ----
  /** 领牌时主动出炸弹的附加惩罚 */
  bombLeadPenalty: number;
  /** 对手剩牌 ≤ 此值时可使用炸弹 */
  bombOpponentRemaining: number;
  /** 对手常规长牌型张数 ≥ 此值时可使用炸弹 */
  bombLongPatternMinLength: number;
  /** 炸完后自己拆解组数 ≤ 此值视为可收尾（直接炸） */
  bombFinishGroups: number;

  // ---- 领牌 / 残局 / 配合 ----
  /** 拆解组数 ≤ 此值进入残局冲刺 */
  endgameGroups: number;
  /** 队友剩牌 ≤ 此值才考虑领牌送队友 */
  partnerFeedMaxRemaining: number;
  /** 领牌时给队友所需牌型的加分 */
  feedBonus: number;
  /** 领牌时每点牌权消耗的扣分 */
  leadWeightCost: number;
  /** 被迫出危险牌型的扣分 */
  avoidPenalty: number;
  /** 被迫出危险单张时，牌权更高反而加分的系数 */
  avoidSingleWeightBonus: number;
  /** 队友已头游时，每张牌一次多出的加分 */
  partnerHeadLengthBonus: number;

  // ---- 初级难度随机性 ----
  easyPartnerPassProbability: number;
  easyBombProbability: number;
}

export const DEFAULT_BOT_PARAMS: BotParams = {
  handBombValue: 100,
  handControlValue: 35,
  handTurnCost: 12,
  handIsolatedSingleCost: 5,

  passDeltaLimit: -12,
  followWeightCost: 0.15,
  pressureWeightBonus: 0.6,
  emergencyRemaining: 2,
  pressureRemaining: 4,
  partnerPassMainWeight: 12,
  partnerPassRemaining: 4,
  partnerFollowMinDelta: 0,

  bombLeadPenalty: 80,
  bombOpponentRemaining: 4,
  bombLongPatternMinLength: 5,
  bombFinishGroups: 1,

  endgameGroups: 2,
  partnerFeedMaxRemaining: 3,
  feedBonus: 30,
  leadWeightCost: 0.15,
  avoidPenalty: 120,
  avoidSingleWeightBonus: 0.6,
  partnerHeadLengthBonus: 1.5,

  easyPartnerPassProbability: 0.5,
  easyBombProbability: 0.5,
};

/**
 * 各难度的默认参数：MASTER 更重视保留大牌，其余与 MEDIUM 相同。
 * MASTER 的 handControlValue 等项来自阶段 1 参数搜索（DECISIONS I91，
 * tools/ai-arena/results/stage1-best.params.json），在 holdout 1000 seeds 整场
 * 复核对旧 MASTER 胜率 90.5%。EASY/MEDIUM 默认值保持历史基线不变。
 */
export const BOT_DIFFICULTY_PARAMS: Record<BotDifficulty, Partial<BotParams>> = {
  EASY: {},
  MEDIUM: {},
  MASTER: {
    followWeightCost: 0.5,
    leadWeightCost: 0.43416080019116426,
    handControlValue: 23.493591334642897,
    handIsolatedSingleCost: 3.7228193773548153,
    pressureWeightBonus: 0.5648863611676574,
    passDeltaLimit: -14.545729109502096,
    partnerPassMainWeight: 10,
    partnerPassRemaining: 3,
    endgameGroups: 1,
    avoidPenalty: 153.45744603467134,
    partnerHeadLengthBonus: 1.3696453047234465,
  },
};

/** 合并默认值（按难度）+ 局部覆盖，得到一份完整参数 */
export function resolveBotParams(difficulty: BotDifficulty, overrides?: Partial<BotParams>): BotParams {
  return {
    ...DEFAULT_BOT_PARAMS,
    ...BOT_DIFFICULTY_PARAMS[difficulty],
    ...(overrides ?? {}),
  };
}

/** 仅校验数字型字段均为有限值（搜索与外部配置加载时使用） */
export function validateBotParams(params: Partial<BotParams>): void {
  for (const [key, value] of Object.entries(params)) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new Error(`BotParams.${key} 必须是有限数字`);
    }
  }
}
