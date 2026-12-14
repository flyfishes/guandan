/**
 * 对局会话票据管理：Game Center 签发，Play Center 网关校验。
 * 同时承担纪元号（epoch）围栏：旧纪元票据被拒绝。
 */
import type { SessionTicket } from "@guandan/play-center-server";

export class SessionManager {
  private readonly tickets = new Map<string, SessionTicket>();
  private readonly roomEpoch = new Map<string, number>();

  public issue(roomId: string, matchId: string, seatNo: number, userId: string): { token: string; epoch: number; ticket: SessionTicket } {
    const epoch = this.roomEpoch.get(roomId) ?? 1;
    this.roomEpoch.set(roomId, epoch);
    const token = `st_${Math.random().toString(36).slice(2)}_${Date.now().toString(36)}`;
    const ticket: SessionTicket = { matchId, seatNo, userId, epoch };
    this.tickets.set(token, ticket);
    return { token, epoch, ticket };
  }

  public resolve(token: string): SessionTicket | null {
    return this.tickets.get(token) ?? null;
  }

  /** 纪元 +1（Host 迁移时调用），使旧票据失效 */
  public bumpEpoch(roomId: string): number {
    const next = (this.roomEpoch.get(roomId) ?? 1) + 1;
    this.roomEpoch.set(roomId, next);
    return next;
  }

  public getEpoch(roomId: string): number {
    return this.roomEpoch.get(roomId) ?? 1;
  }

  public revokeRoom(roomId: string): void {
    for (const [token, t] of this.tickets) {
      if (t.matchId.startsWith(roomId)) this.tickets.delete(token);
    }
  }
}
