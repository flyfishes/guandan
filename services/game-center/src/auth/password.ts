/**
 * 密码哈希与强度校验（doc/account-system-design.md 安全要点 0）。
 * 使用 Node 内置 crypto.scrypt（N=16384, r=8, p=1），每账号独立 16 字节随机盐。
 * 存储格式：`hash:salt`（均 hex）。任何日志/响应永不输出密码或哈希。
 */
import { randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scrypt = promisify(scryptCb) as (password: string, salt: Buffer, keylen: number) => Promise<Buffer>;

const KEYLEN = 64;
const N = 16_384; // 2^14
export const MIN_PASSWORD_LENGTH = 8;

export interface PasswordValidation {
  ok: boolean;
  error?: string;
}

/** 强度要求：≥8 位且包含字母（建议数字+字母组合） */
export function validatePasswordStrength(password: string): PasswordValidation {
  if (password.length < MIN_PASSWORD_LENGTH) {
    return { ok: false, error: `密码长度至少 ${MIN_PASSWORD_LENGTH} 位` };
  }
  if (password.length > 128) return { ok: false, error: "密码过长" };
  if (!/[A-Za-z]/.test(password)) {
    return { ok: false, error: "密码必须包含字母" };
  }
  if (!/[\d\W]/.test(password)) {
    return { ok: false, error: "密码必须包含数字或符号" };
  }
  return { ok: true };
}

/** 生成 `hash:salt` */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = await scrypt(password, salt, KEYLEN);
  return `${derived.toString("hex")}:${salt.toString("hex")}`;
}

/** 恒定时间校验 */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [hashHex, saltHex] = stored.split(":");
  if (!hashHex || !saltHex) return false;
  const salt = Buffer.from(saltHex, "hex");
  const derived = await scrypt(password, salt, KEYLEN);
  const expected = Buffer.from(hashHex, "hex");
  if (expected.length !== derived.length) return false;
  return timingSafeEqual(derived, expected);
}

// ==================== 账号锁定（防爆破，安全要点 §安全要点） ====================

interface LockState {
  failures: number;
  lockedUntil: number;
}

const LOCK_THRESHOLD = 5; // 连续错 5 次
const LOCK_MS = 15 * 60_000; // 锁 15 分钟

export class LoginAttemptTracker {
  private readonly states = new Map<string, LockState>();

  /** 是否处于锁定中 */
  public isLocked(key: string, now = Date.now()): boolean {
    const st = this.states.get(key);
    return !!st && st.lockedUntil > now;
  }

  /** 记录一次失败；达到阈值后锁定。返回剩余锁定毫秒（0 表示未锁定） */
  public recordFailure(key: string, now = Date.now()): number {
    const st = this.states.get(key) ?? { failures: 0, lockedUntil: 0 };
    st.failures += 1;
    if (st.failures >= LOCK_THRESHOLD) {
      st.lockedUntil = now + LOCK_MS;
      st.failures = 0;
    }
    this.states.set(key, st);
    return Math.max(0, st.lockedUntil - now);
  }

  /** 成功登录后清零 */
  public clear(key: string): void {
    this.states.delete(key);
  }
}

// ==================== 账号标识（用户名/邮箱） ====================

export const USERNAME_RE = /^\w{2,16}$/;
/** RFC 5322 简化校验：本地域@域名，不追完整合规 */
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export type AccountType = "USERNAME" | "EMAIL";

/** 按设计约定：以 @ 判定按邮箱处理，否则按用户名。返回 null 表示格式非法 */
export function classifyAccount(account: string): { type: AccountType; normalized: string } | null {
  const trimmed = account.trim();
  if (trimmed.includes("@")) {
    const lower = trimmed.toLowerCase();
    return EMAIL_RE.test(lower) ? { type: "EMAIL", normalized: lower } : null;
  }
  return USERNAME_RE.test(trimmed) ? { type: "USERNAME", normalized: trimmed } : null;
}

/** PASSWORD 身份的 externalId 键（前缀区分用户名/邮箱） */
export function passwordExternalId(type: AccountType, normalized: string): string {
  return type === "EMAIL" ? `e:${normalized}` : `u:${normalized}`;
}

/** 展示用（不泄露完整邮箱也是常见做法，但本方案选择完整展示邮箱给本人） */
export function passwordDisplay(type: AccountType, normalized: string): string {
  return normalized;
}
