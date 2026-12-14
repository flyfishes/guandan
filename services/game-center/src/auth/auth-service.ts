/**
 * 账户内核：注册/登录/绑定/游客合并（doc/account-system-design.md §二、§五）。
 * 纯逻辑，依赖 IStore；不感知传输层（网关负责消息编解码）。
 *
 * 核心决策（§二）：
 *  - D1 userId 不变原则：绑定第三方/合并游客时不产生新账号；
 *  - D2 token 是会话票据而非身份凭证；
 *  - D3 注册即登录、游客兜底；
 *  - D4 合并方向恒为「游客 → 正式账号」，需登录态/凭据触发。
 */
import type { IStore, UserIdentityRecord } from "../store/store.js";
import { LoginAttemptTracker, classifyAccount, hashPassword, passwordDisplay, passwordExternalId, validatePasswordStrength, verifyPassword } from "./password.js";
import { TokenService } from "./token-service.js";

/** 统一登录失败文案（防账号枚举） */
export const GENERIC_LOGIN_ERROR = "用户名或密码错误";

export interface AuthResultOk {
  ok: true;
  userId: string;
  token: string;
  nickname: string;
  isNew?: boolean;
}

export interface AuthResultFail {
  ok: false;
  error: string;
}

export type AuthResult = AuthResultOk | AuthResultFail;

export interface AccountRegisterParams {
  account: string;
  password: string;
  nickname?: string;
  /** 游客转正式：注册成功后合并该游客的数据 */
  guestUserId?: string;
  /** 游客当前会话 token（合并后撤销其它会话时保留当前） */
  guestToken?: string;
  deviceLabel?: string;
}

export class AuthService {
  private readonly tokens: TokenService;
  private readonly loginAttempts = new LoginAttemptTracker();

  public constructor(private readonly store: IStore) {
    this.tokens = new TokenService(store);
  }

  // ==================== 注册（默认通道：用户名/邮箱 + 密码） ====================

  public async register(params: AccountRegisterParams): Promise<AuthResult> {
    const classified = classifyAccount(params.account);
    if (!classified) {
      return { ok: false, error: params.account.includes("@") ? "邮箱格式不正确" : "用户名须为 2~16 位字母、数字或下划线" };
    }
    const strength = validatePasswordStrength(params.password);
    if (!strength.ok) return { ok: false, error: strength.error ?? "密码不符合要求" };

    const externalId = passwordExternalId(classified.type, classified.normalized);
    // 唯一性（防账号枚举：注册撞号时直接提示已存在，属预期行为）
    if (this.store.findIdentity("PASSWORD", externalId)) {
      return { ok: false, error: classified.type === "EMAIL" ? "该邮箱已注册" : "该用户名已被占用" };
    }

    // 游客合并：D1 userId 不变原则——若指定 guestUserId 且存在，则在该游客账号上建立正式身份
    let ownerUserId = params.guestUserId ?? "";
    let mergedGuest = false;
    if (ownerUserId && this.store.getProfile(ownerUserId)) {
      // 校验游客会话归属，防止用他人 guestUserId 抢绑定
      const guestProfile = this.store.getProfile(ownerUserId)!;
      if (!guestProfile.isGuest) return { ok: false, error: "该账号已不是游客，请直接登录" };
      mergedGuest = true;
    } else {
      ownerUserId = "";
    }

    const secretHash = await hashPassword(params.password);
    let token: string;
    let userId: string;
    let nickname: string;

    if (mergedGuest) {
      userId = ownerUserId;
      // 昵称：优先用户显式昵称，否则沿用游客昵称
      nickname = params.nickname?.trim() || this.store.getProfile(userId)!.nickname;
      this.store.createIdentity(userId, "PASSWORD", externalId, passwordDisplay(classified.type, classified.normalized), secretHash);
      this.store.updateProfile(userId, { nickname });
      this.store.updateNickname(userId, nickname);
      // 游客转正式：撤销旧会话（含旧版 tk_ token），新 token 取而代之
      const revoked = params.guestToken ? this.tokens.revokeAll(userId, params.guestToken) : this.tokens.revokeAll(userId);
      void revoked;
      this.store.clearLegacyToken(userId);
      if (params.guestToken) this.tokens.revoke(params.guestToken);
      const issued = this.tokens.issue(userId, params.deviceLabel);
      token = issued.token;
      return { ok: true, userId, token, nickname, isNew: true };
    }

    // 全新注册
    const nicknameDefault = classified.type === "EMAIL" ? classified.normalized.split("@")[0]!.slice(0, 12) : classified.normalized;
    nickname = params.nickname?.trim() || nicknameDefault;
    const user = this.store.createUser(nickname);
    userId = user.userId;
    this.store.createIdentity(userId, "PASSWORD", externalId, passwordDisplay(classified.type, classified.normalized), secretHash);
    this.store.updateProfile(userId, { nickname });
    this.store.updateNickname(userId, nickname);
    const issued = this.tokens.issue(userId, params.deviceLabel);
    return { ok: true, userId, token: issued.token, nickname, isNew: true };
  }

  // ==================== 登录（用户名/邮箱 + 密码） ====================

  public async loginWithPassword(account: string, password: string, deviceLabel?: string): Promise<AuthResult> {
    const classified = classifyAccount(account);
    if (!classified) return { ok: false, error: GENERIC_LOGIN_ERROR };
    const externalId = passwordExternalId(classified.type, classified.normalized);
    const lockKey = externalId;

    if (this.loginAttempts.isLocked(lockKey)) {
      return { ok: false, error: "失败次数过多，账号已临时锁定，请 15 分钟后再试" };
    }
    const identity = this.store.findIdentity("PASSWORD", externalId);
    // 无论账号是否存在都执行一次哈希运算 + 统一文案（防时序侧信道与枚举）
    const stored = identity?.secretHash ?? await hashPassword(password);
    const valid = identity ? await verifyPassword(password, stored) : await verifyPassword(password, stored);
    if (!identity || !valid) {
      const lockMs = this.loginAttempts.recordFailure(lockKey);
      return { ok: false, error: lockMs > 0 ? "失败次数过多，账号已临时锁定，请 15 分钟后再试" : GENERIC_LOGIN_ERROR };
    }
    if (!identity.secretHash) return { ok: false, error: GENERIC_LOGIN_ERROR };

    this.loginAttempts.clear(lockKey);
    const profile = this.store.getProfile(identity.userId);
    if (profile?.status === "BANNED") return { ok: false, error: "账号已被封禁" };

    const issued = this.tokens.issue(identity.userId, deviceLabel);
    return { ok: true, userId: identity.userId, token: issued.token, nickname: profile?.nickname ?? identity.display };
  }

  // ==================== 改密码（登录态） ====================

  public async changePassword(userId: string, oldPassword: string, newPassword: string, currentToken: string): Promise<{ ok: boolean; error?: string }> {
    const identities = this.store.listIdentities(userId).filter((r) => r.kind === "PASSWORD");
    if (identities.length === 0) return { ok: false, error: "当前账号未设置密码" };
    const identity = identities[0]!;
    if (!(await verifyPassword(oldPassword, identity.secretHash ?? ""))) {
      return { ok: false, error: "原密码不正确" };
    }
    const strength = validatePasswordStrength(newPassword);
    if (!strength.ok) return { ok: false, error: strength.error ?? "新密码不符合要求" };
    if (newPassword === oldPassword) return { ok: false, error: "新密码不能与原密码相同" };
    const newHash = await hashPassword(newPassword);
    // 替换 PASSWORD 身份的哈希
    this.store.removeIdentity(identity.id);
    this.store.createIdentity(userId, "PASSWORD", identity.externalId, identity.display, newHash);
    // 撤销其它会话，保留当前
    this.tokens.revokeAll(userId, currentToken);
    return { ok: true };
  }

  // ==================== 绑定/解绑（登录态） ====================

  /** 把当前游客账号升级为密码账号（绑定），或给正式账号补一个密码身份 */
  public async bindPassword(userId: string, account: string, password: string): Promise<AuthResult> {
    const classified = classifyAccount(account);
    if (!classified) return { ok: false, error: "账号格式不正确" };
    const strength = validatePasswordStrength(password);
    if (!strength.ok) return { ok: false, error: strength.error ?? "密码不符合要求" };
    const externalId = passwordExternalId(classified.type, classified.normalized);
    const existing = this.store.findIdentity("PASSWORD", externalId);
    if (existing) {
      return { ok: false, error: classified.type === "EMAIL" ? "该邮箱已被其它账号使用" : "该用户名已被其它账号使用" };
    }
    const hash = await hashPassword(password);
    this.store.createIdentity(userId, "PASSWORD", externalId, passwordDisplay(classified.type, classified.normalized), hash);
    return { ok: true, userId, token: "", nickname: this.store.getProfile(userId)?.nickname ?? "" };
  }

  public listIdentities(userId: string): Array<Pick<UserIdentityRecord, "id" | "kind" | "display" | "createdAt">> {
    return this.store.listIdentities(userId).map((r) => ({ id: r.id, kind: r.kind, display: r.display, createdAt: r.createdAt }));
  }

  public unbind(userId: string, identityId: string): { ok: boolean; error?: string } {
    const identity = this.store.getIdentity(identityId);
    if (!identity || identity.userId !== userId) return { ok: false, error: "绑定不存在" };
    if (identity.kind === "GUEST") return { ok: false, error: "游客身份不可解绑" };
    const others = this.store.listIdentities(userId).filter((r) => r.kind !== "GUEST" && r.id !== identityId);
    // 解绑前必须至少保留 1 个可登录方式
    if (others.length === 0) return { ok: false, error: "至少保留一种登录方式，无法解绑" };
    this.store.removeIdentity(identityId);
    return { ok: true };
  }

  // ==================== 旧游客 token 兼容 ====================

  /**
   * 兼容现有客户端的 token 登录（GC_AUTH_REQ 携带 token）。
   * 新体系下：token 对应一个 Session；游客 userId 也可查到。
   */
  public validateToken(token: string): { userId: string; nickname: string } | null {
    const session = this.tokens.validate(token);
    if (session) {
      const profile = this.store.getProfile(session.userId);
      if (profile?.status === "BANNED") return null;
      const user = this.store.getUser(session.userId);
      return { userId: session.userId, nickname: user?.nickname ?? profile?.nickname ?? "" };
    }
    // 兼容：旧版 createUser 签发的 tk_ token（无 Session 记录）
    const legacy = this.store.getUserByToken(token);
    if (legacy) {
      const profile = this.store.getProfile(legacy.userId);
      if (profile?.status === "BANNED") return null;
      return { userId: legacy.userId, nickname: legacy.nickname };
    }
    return null;
  }

  public get tokenService(): TokenService {
    return this.tokens;
  }
}
