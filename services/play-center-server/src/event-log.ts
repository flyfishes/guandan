/**
 * Host 侧带序号的事件日志（对应 arch-gameCenter.md `HostEventLog`）。
 * 保留最近 retentionLimit 条；超出窗口的缺口请求返回 null，由调用方下发全量快照。
 */
import type { GameEvent } from "@guandan/play-center-core";

export class EventLog {
  private events: GameEvent[] = [];
  public epoch: number;

  public constructor(
    epoch: number,
    private readonly retentionLimit = 512,
  ) {
    this.epoch = epoch;
  }

  public append(event: GameEvent): GameEvent {
    this.events.push(event);
    if (this.events.length > this.retentionLimit) this.events.splice(0, this.events.length - this.retentionLimit);
    return event;
  }

  public appendAll(events: readonly GameEvent[]): void {
    for (const e of events) this.append(e);
  }

  /** 取 (fromSeq, toSeq] 区间的事件；缺口已超出保留窗口时返回 null */
  public range(fromSeq: number, toSeq: number): GameEvent[] | null {
    if (this.events.length === 0) return null;
    const oldest = this.events[0]!.seqNo;
    if (fromSeq < oldest - 1) return null;
    return this.events.filter((e) => e.seqNo > fromSeq && e.seqNo <= toSeq);
  }

  /** 自 fromSeq（不含）之后的全部事件；超出窗口返回 null */
  public since(fromSeq: number): GameEvent[] | null {
    const latest = this.events.length > 0 ? this.events[this.events.length - 1]!.seqNo : 0;
    if (fromSeq >= latest) return [];
    return this.range(fromSeq, latest);
  }

  public get latestSeqNo(): number {
    return this.events.length > 0 ? this.events[this.events.length - 1]!.seqNo : 0;
  }

  public get oldestSeqNo(): number {
    return this.events.length > 0 ? this.events[0]!.seqNo : 0;
  }

  public get size(): number {
    return this.events.length;
  }

  /** 纪元切换（迁移）后重建日志 */
  public reset(epoch: number): void {
    this.events = [];
    this.epoch = epoch;
  }
}
