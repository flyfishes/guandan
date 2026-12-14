/**
 * 账户面板（doc/account-system-design.md §六）：
 *  - 登录模式：账号密码为主 Tab（注册/登录双形态），游客一键进入为次级按钮；
 *  - 个人中心模式：资料/段位看板、改密码、已绑定方式管理。
 * 两种模式由 props.mode 切换（App 顶层控制）。
 */
import { useEffect, useState } from "react";
import type { GameClient } from "../network/game-client.js";
import { TIER_NAMES } from "./tier-names.js";

const TIER_ORDER = ["BRONZE", "SILVER", "GOLD", "PLATINUM", "DIAMOND", "MASTER", "GRANDMASTER"];

export function AccountPanel({
  client,
  onBack,
  onError,
  mode,
}: {
  client: GameClient;
  onBack: () => void;
  onError: (msg: string) => void;
  mode: "login" | "profile";
}) {
  const [tab, setTab] = useState<"register" | "login">("register");
  const [account, setAccount] = useState("");
  const [password, setPassword] = useState("");
  const [nickname, setNickname] = useState("");
  const [busy, setBusy] = useState(false);
  const [profile, setProfile] = useState<Awaited<ReturnType<GameClient["fetchProfile"]>> | null>(null);
  const [identities, setIdentities] = useState<Awaited<ReturnType<GameClient["fetchIdentities"]>>>([]);
  const [oldPwd, setOldPwd] = useState("");
  const [newPwd, setNewPwd] = useState("");

  useEffect(() => {
    if (mode !== "profile" || !client.userId) return;
    void client
      .fetchProfile()
      .then(setProfile)
      .catch((e: unknown) => onError(e instanceof Error ? e.message : String(e)));
    void client
      .fetchIdentities()
      .then(setIdentities)
      .catch(() => setIdentities([]));
  }, [client, mode, onError]);

  const submitAuth = (): void => {
    if (busy) return;
    setBusy(true);
    void (async () => {
      try {
        if (tab === "register") {
          const r = await client.registerWithPassword(account.trim(), password, nickname.trim() || undefined);
          localStorage.setItem("gd_nick", r.nickname);
          onBack();
        } else {
          const r = await client.loginWithPassword(account.trim(), password);
          localStorage.setItem("gd_nick", r.nickname);
          onBack();
        }
      } catch (e) {
        onError(e instanceof Error ? e.message : String(e));
      } finally {
        setBusy(false);
      }
    })();
  };

  const submitChangePassword = (): void => {
    if (busy) return;
    setBusy(true);
    void client
      .changePassword(oldPwd, newPwd)
      .then(() => {
        setOldPwd("");
        setNewPwd("");
        onError("密码已更新（其它设备已下线）");
      })
      .catch((e: unknown) => onError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };

  if (mode === "login") {
    return (
      <div className="lobby">
        <div className="card-panel" style={{ width: "min(420px, 94vw)" }}>
          <h2 style={{ margin: 0, color: "var(--gold)" }}>账号登录</h2>
          <div className="row" role="tablist" style={{ gap: 8 }}>
            <button className={tab === "register" ? "primary" : "ghost"} role="tab" aria-selected={tab === "register"} onClick={() => setTab("register")}>
              注册
            </button>
            <button className={tab === "login" ? "primary" : "ghost"} role="tab" aria-selected={tab === "login"} onClick={() => setTab("login")}>
              登录
            </button>
          </div>
          <label>
            {tab === "register" ? "用户名或邮箱" : "用户名 / 邮箱"}
            <input
              data-testid="account-input"
              value={account}
              placeholder={tab === "register" ? "如 guandan_player 或 you@mail.com" : ""}
              onChange={(e) => setAccount(e.target.value)}
            />
          </label>
          {tab === "register" && (
            <label>
              昵称（可选，默认取用户名）
              <input data-testid="reg-nickname" value={nickname} onChange={(e) => setNickname(e.target.value)} />
            </label>
          )}
          <label>
            密码（≥8 位，含字母与数字）
            <input data-testid="password-input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
          </label>
          <button data-testid="submit-auth" className="primary" disabled={busy || !account.trim() || !password} onClick={submitAuth}>
            {busy ? "处理中…" : tab === "register" ? "注册并进入" : "登录"}
          </button>
          <div className="row" style={{ justifyContent: "space-between" }}>
            <button className="ghost" data-testid="guest-entry" onClick={onBack}>
              游客直接进入
            </button>
            <span style={{ color: "var(--muted)", fontSize: 13 }}>手机号 / 微信 / Apple 登录即将开放</span>
          </div>
        </div>
      </div>
    );
  }

  // 个人中心
  const rankLabel = profile?.rank
    ? `${TIER_NAMES[profile.rank.tier] ?? profile.rank.tier} ${["I", "II", "III"][profile.rank.division - 1] ?? ""} · ${profile.rank.points} 分`
    : "暂无段位（完成一场排位赛后显示）";
  return (
    <div className="lobby" style={{ justifyContent: "flex-start" }}>
      <div className="card-panel" style={{ width: "min(560px, 96vw)" }}>
        <div className="row" style={{ justifyContent: "space-between" }}>
          <h2 style={{ margin: 0, color: "var(--gold)" }}>个人中心</h2>
          <button className="ghost" onClick={onBack}>
            返回大厅
          </button>
        </div>
        <div className="sub" data-testid="profile-line">
          {profile ? (
            <>
              {profile.nickname} · {profile.isGuest ? "游客账号" : "正式账号"} · 段位：{rankLabel}
              {profile.stats ? ` · 排位 ${profile.stats.rankedWins}/${profile.stats.totalMatches} 胜 · 双下 ${profile.stats.doubleDownRounds} 局` : ""}
            </>
          ) : (
            "加载中…"
          )}
        </div>

        <h3 style={{ margin: "12px 0 6px" }}>修改密码</h3>
        <label>
          原密码
          <input data-testid="old-password" type="password" value={oldPwd} onChange={(e) => setOldPwd(e.target.value)} />
        </label>
        <label>
          新密码（≥8 位，含字母与数字）
          <input data-testid="new-password" type="password" value={newPwd} onChange={(e) => setNewPwd(e.target.value)} />
        </label>
        <button className="primary" data-testid="submit-password" disabled={busy || !oldPwd || !newPwd} onClick={submitChangePassword}>
          更新密码
        </button>

        <h3 style={{ margin: "12px 0 6px" }}>已绑定的登录方式</h3>
        <div className="sub" data-testid="identity-list">
          {identities.length === 0
            ? "尚未绑定（游客账号可在登录页注册转为正式账号，数据不丢失）"
            : identities.map((x) => (
                <span key={x.identityId} className="pill">
                  {x.kind === "PASSWORD" ? "账号密码" : x.kind === "PHONE" ? "手机号" : x.kind === "WECHAT" ? "微信" : x.kind === "APPLE" ? "Apple" : "游客"} · {x.display}
                </span>
              ))}
        </div>
      </div>
    </div>
  );
}

// 供 RankDto tier 排序等场景使用（导出避免 tree-shake 警告）
export const TIER_SEQUENCE = TIER_ORDER;
