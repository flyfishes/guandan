/**
 * 会话签发/校验/续期（doc/account-system-design.md §安全要点 2）。
 * token 仅存 SHA-256 哈希；日志/响应不输出完整 token。
 * 有效期 7 天滑动续期（剩余 <2 天时自动续到 7 天）。
 */
import { createHash, randomBytes } from "node:crypto";
import type { IStore, SessionRecord } from "../store/store.js";

export const SESSION_TTL_MS = 7 * 24 * 60 * 60_000;
/** 剩余不足 2 天时续期 */
const RENEW_THRESHOLD_MS = 2 * 24 * 60 * 60_000;

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function generateToken(): string {
  // 128 bit 随机 + 时间戳片段，碰撞概率可忽略
  return `st_${randomBytes(24).toString("base64url")}_${Date.now().toString(36)}`;
}

/** 对外展示的脱敏形式（日志/会话列表用） */
export function maskToken(tokenHash: string): string {
  return tokenHash.slice(0, 8);
}

export interface IssuedSession {
  token: string;
  record: SessionRecord;
}

export class TokenService {
  public constructor(private readonly store: IStore) {}

  public issue(userId: string, deviceLabel?: string): IssuedSession {
    const token = generateToken();
    const tokenHash = hashToken(token);
    const expiresAt = Date.now() + SESSION_TTL_MS;
    const record = this.store.createSession(userId, tokenHash, expiresAt, deviceLabel);
    return { token, record };
  }

  /**
   * 校验会话：存在且未过期即有效；剩余 < 2 天时滑动续期到 7 天。
   * 返回 null 表示无效/过期。
   */
  public validate(token: string): SessionRecord | null {
    const tokenHash = hashToken(token);
    const rec = this.store.getSessionByTokenHash(tokenHash);
    if (!rec) return null;
    const now = Date.now();
    if (rec.expiresAt <= now) {
      this.store.revokeSession(tokenHash);
      return null;
    }
    if (rec.expiresAt - now < RENEW_THRESHOLD_MS) {
      const next = now + SESSION_TTL_MS;
      this.store.touchSession(tokenHash, next);
      return { ...rec, expiresAt: next };
    }
    return rec;
  }

  public revoke(token: string): boolean {
    return this.store.revokeSession(hashToken(token));
  }

  public revokeAll(userId: string, exceptToken?: string): number {
    return this.store.revokeAllSessions(userId, exceptToken ? hashToken(exceptToken) : undefined);
  }
}
