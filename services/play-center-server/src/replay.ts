/**
 * 录像存证：记录洗牌种子与完整操作流水，供战后回放与争议复核。
 * 对应 doc/arch-platform.md：“对局结束把 Seed 与操作序列压缩后异步写入”。
 */
import type { CardDto, ReplayActionDto, ReplayRecordDto, ReplayRoundDto } from "@guandan/protocol";
import type { GameEvent, RoundSettlement } from "@guandan/play-center-core";

export interface ReplayPlayer {
  userId: string;
  nickname: string;
  seatNo: number;
  team: 0 | 1;
  isBot: boolean;
}

export class ReplayRecorder {
  private actions: ReplayActionDto[] = [];
  private rounds: ReplayRoundDto[] = [];
  private seq = 0;

  public constructor(
    public readonly matchId: string,
    public readonly roomKind: "FRIEND" | "RANKED",
    private readonly players: ReplayPlayer[],
  ) {}

  /** 从引擎对外事件中提取操作流水 */
  public recordEvent(ev: GameEvent, roundNo: number): void {
    switch (ev.kind) {
      case "TRIBUTE_SUBMITTED": {
        const p = ev.payload as { cardId: number };
        this.push(roundNo, "TRIBUTE", ev.seatNo!, [p.cardId]);
        break;
      }
      case "RETURN_SUBMITTED": {
        const p = ev.payload as { cardId: number };
        this.push(roundNo, "RETURN_TRIBUTE", ev.seatNo!, [p.cardId]);
        break;
      }
      case "PLAYED": {
        // 记录牌面与牌型，供“对局记录明细”展示（DECISIONS.md I54）
        const p = ev.payload as { cards?: CardDto[]; pattern?: { type: string }; cards_?: Array<{ id: number }> };
        const cards = p.cards;
        if (cards) {
          this.pushWithMeta(roundNo, "PLAY", ev.seatNo!, cards, p.pattern?.type);
        } else {
          this.push(roundNo, "PLAY", ev.seatNo!, (p.cards_ ?? []).map((c) => c.id));
        }
        break;
      }
      case "PASSED":
        this.push(roundNo, "PASS", ev.seatNo!, []);
        break;
      case "ROUND_SETTLED": {
        const s = ev.payload as RoundSettlement;
        this.rounds.push({
          roundNo: s.roundNo,
          levelRank: s.levelRank,
          finishedOrder: s.finishedOrder,
          winTeam: s.winTeam,
          resultType: s.resultType,
          levelGain: s.levelGain,
          passedA: s.passedA,
        });
        break;
      }
      default:
        break;
    }
  }

  private push(roundNo: number, type: ReplayActionDto["type"], seatNo: number, cardIds: number[]): void {
    this.seq += 1;
    this.actions.push({ roundNo, seq: this.seq, type, seatNo, cardIds });
  }

  private pushWithMeta(roundNo: number, type: ReplayActionDto["type"], seatNo: number, cards: CardDto[], patternType?: string): void {
    this.seq += 1;
    this.actions.push({ roundNo, seq: this.seq, type, seatNo, cardIds: cards.map((c) => c.id), cards, patternType });
  }

  public finalize(finishedAt: number, winnerTeam: 0 | 1, teamLevels: [number, number], seed: number): ReplayRecordDto {
    return {
      replayCode: makeReplayCode(this.matchId),
      matchId: this.matchId,
      roomKind: this.roomKind,
      finishedAt,
      winnerTeam,
      teamLevels,
      players: this.players,
      seed,
      actions: this.actions,
      rounds: this.rounds,
    };
  }

  public get actionCount(): number {
    return this.actions.length;
  }
}

/** 6 位大写回放码（去除易混淆字符） */
export function makeReplayCode(matchId: string): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let h = 2166136261;
  for (const ch of matchId) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 16777619) >>> 0;
  }
  h = (h ^ (Date.now() & 0xffff)) >>> 0;
  let code = "";
  for (let i = 0; i < 6; i++) {
    code += alphabet[h % alphabet.length]!;
    h = (Math.imul(h, 1103515245) + 12345) >>> 0;
  }
  return code;
}
