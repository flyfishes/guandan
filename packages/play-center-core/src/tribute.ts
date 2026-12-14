/**
 * 进贡、还贡（含全大牌兜底）、抗贡判定与合法牌校验。对应 doc/game-rule.md 第四节。
 */
import type { Card } from "./types.js";

/**
 * 合法进贡牌：手中最大的牌（红桃级牌“逢人配”不可进贡）。
 * 若手中只剩逢人配（极端情况），则退化为允许进贡逢人配中的最大者。
 */
export function getEligibleTributeCards(hand: readonly Card[]): Card[] {
  const nonWild = hand.filter((c) => !c.isWild);
  const pool = nonWild.length > 0 ? nonWild : [...hand];
  const maxW = Math.max(...pool.map((c) => c.weight));
  return pool.filter((c) => c.weight === maxW);
}

export interface ReturnEligibility {
  cards: Card[];
  /** true 表示全手牌均大于 10，须还权重最小的牌 */
  isFallback: boolean;
}

/**
 * 合法还贡牌：
 * - 常规：牌点 ≤ 10 且非逢人配（普通级牌若点数 ≤ 10 可以还）
 * - 兜底：全手牌均 > 10 时，还权重最小的牌
 */
export function getEligibleReturnCards(hand: readonly Card[]): ReturnEligibility {
  const normal = hand.filter((c) => !c.isWild && c.rank <= 10);
  if (normal.length > 0) return { cards: normal, isFallback: false };
  const minW = Math.min(...hand.map((c) => c.weight));
  return { cards: hand.filter((c) => c.weight === minW), isFallback: true };
}

/**
 * 判定抗贡：
 * - 单下（上一局非双下）：末游手中有两张大王
 * - 双下：三游与末游合计有两张大王
 */
export function isAntiTribute(handOfLast: readonly Card[], handOfThird: readonly Card[] | null): boolean {
  const count = (h: readonly Card[]) => h.filter((c) => c.rank === 16).length;
  if (handOfThird === null) return count(handOfLast) >= 2;
  return count(handOfLast) + count(handOfThird) >= 2;
}

/**
 * 双下进贡配对规则：
 * - 贡牌点数（权重）不同：牌大者给头游，牌小者给二游
 * - 点数相同：按顺时针方向进贡，等价于“头游的上家 → 头游，头游的下家 → 二游”
 *
 * 返回每个进贡者的目标座位。
 */
export function assignDoubleTributeTargets(
  headSeat: number,
  secondSeat: number,
  tributes: Array<{ fromSeat: number; card: Card }>,
): Array<{ fromSeat: number; toSeat: number }> {
  const [a, b] = tributes;
  if (!a || !b) throw new Error("双下进贡需要两名进贡者");
  if (a.card.weight !== b.card.weight) {
    const big = a.card.weight > b.card.weight ? a : b;
    const small = big === a ? b : a;
    return [
      { fromSeat: big.fromSeat, toSeat: headSeat },
      { fromSeat: small.fromSeat, toSeat: secondSeat },
    ];
  }
  // 同点：头游的上家给头游，头游的下家给二游
  // 行牌顺序为逆时针（座位号递增），因此 seat+1 为上家、seat+3 为下家
  const upstreamOfHead = (headSeat + 1) % 4;
  const aToHead = a.fromSeat === upstreamOfHead;
  return [
    { fromSeat: a.fromSeat, toSeat: aToHead ? headSeat : secondSeat },
    { fromSeat: b.fromSeat, toSeat: aToHead ? secondSeat : headSeat },
  ];
}

/**
 * 还贡/进贡完成后的首出座位：
 * - 单下：末游（进贡者）先出
 * - 双下：进贡牌大者先出；同点则头游的下家先出
 */
export function firstLeaderAfterTribute(
  mode: "SINGLE" | "DOUBLE",
  headSeat: number,
  tasks: ReadonlyArray<{ fromSeat: number; toSeat: number | null; tributedCard: Card | null }>,
): number {
  if (mode === "SINGLE") return tasks[0]!.fromSeat;
  const [a, b] = tasks;
  const wa = a!.tributedCard!.weight;
  const wb = b!.tributedCard!.weight;
  if (wa !== wb) return wa > wb ? a!.fromSeat : b!.fromSeat;
  const downstreamOfHead = (headSeat + 3) % 4;
  return [a!.fromSeat, b!.fromSeat].includes(downstreamOfHead) ? downstreamOfHead : a!.fromSeat;
}
