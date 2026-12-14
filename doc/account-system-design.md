# 玩家账户系统设计方案（Phase 1.5）

> 状态：**待评审方案**（未实现）
> 目标：在现有 Game Center 的游客模式基础上，补齐账号体系。**默认登录方式为用户名/邮箱 + 密码**（注册即登录，无需短信或第三方资质）；手机号验证码、微信、Apple ID 为可选增强通道；预留段位成长与好友社交的数据结构。
> 设计原则：① 不破坏现有 `token` 恢复会话的客户端流程 ② 存储走既有 `IStore` 抽象，默认内存实现可直接跑 ③ 安全边界清晰（token 不落日志；密码仅存加盐哈希，任何通道都不落明文日志）。

---

## 一、现状与差距

### 1.1 现状

| 项 | 现状 |
| --- | --- |
| 登录方式 | 仅游客模式：`GC_AUTH_REQ{nickname}` → 服务端 `createUser()` 生成 `userId` + `token` |
| 身份标识 | `userId`（`u_<seq>_<rand>`）+ `token`（随机串，内存 Map 索引） |
| 会话恢复 | 客户端 localStorage 保存 token，重连携带恢复（同一 userId、昵称、战绩） |
| 数据 | `UserRecord{userId, nickname, token, createdAt}` + `PlayerStatsDto`（战绩） |

### 1.2 差距（对照 PRD）

| PRD 要求 | 差距 |
| --- | --- |
| **用户名/邮箱 + 密码**（默认方式） | 无用户名/邮箱字段、无密码哈希与校验逻辑 |
| 手机号验证码登录 | 无手机号字段、无验证码通道（可选增强通道） |
| 微信 / Apple ID 一键登录 | 无 OAuth 对接与第三方账号绑定 |
| 游客体验模式 | 有，但游客与正式账号**无法合并**（游客数据会丢） |
| 段位（青铜至雀圣） | 战绩有数据，无段位计算 |
| 好友/社交 | 完全没有（本方案只预留表结构，Phase 2 实现） |

---

## 二、总体设计

### 2.1 核心模型：身份（Identity）与资料（Profile）分离

```
┌────────────┐ 1     n ┌──────────────────┐
│  User      │─────────│  UserIdentity    │   一个账号可绑定多种登录方式
│  (资料/状态)│         │  (credential)    │   phone / wechat / apple / guest
└────────────┘         └──────────────────┘
       │ 1                    n
       │                      └── guest 身份可与正式账号「合并」→ 数据不丢
       ▼
┌──────────────────┐   ┌──────────────────┐
│ UserStats        │   │ UserSettings     │   战绩 / 段位 / 偏好
└──────────────────┘   └──────────────────┘
```

**关键决策 D1：`userId` 不变原则**。绑定第三方或合并游客时，`userId` 保持不变，只新增 Identity 记录。所有战绩/回放/好友关系以 `userId` 为外键，合并等于把旧 guest Identity 标记为 `merged`，无需迁移任何业务数据。

**关键决策 D2：token 是会话票据，不是身份凭证**。沿用现有机制：登录成功 → 签发短期 token（含过期与刷新）。同一账号多端登录各自持 token；token 泄漏的影响面 = 该会话。

**关键决策 D3：注册即登录，登录即游客兜底**。任何登录方式失败都不阻断“先玩起来”：游客模式永远可用，正式登录是增强而非门槛（符合 PRD“免安装即开即玩”）。

### 2.2 登录方式与实现要点

| 方式 | 流程 | 服务端要点 | 一阶段范围 |
| --- | --- | --- | --- |
| **用户名/邮箱 + 密码（默认方式）** | 注册表单（用户名或邮箱 + 密码 + 昵称）→ 提交即注册并登录；已有账号则密码登录 | ① 唯一键：用户名（`^\w{2,16}$` 大小写字母数字下划线）或邮箱（RFC 简化校验 + 大小写归一），二者任选其一注册，均可用于登录 ② **密码哈希：scrypt**（Node 内置 `crypto.scrypt`，N=16384/r=8/p=1，每账号独立 16 字节随机盐，存 `hash:salt`，不引入 bcrypt/argon2 外部依赖）③ 登录失败限制：同账号连续错 5 次锁定 15 分钟（内存计数），错误提示统一为"用户名或密码错误"（不泄露账号是否存在）④ 注册限流：同一 IP 短时间批量注册告警（一阶段记录不拦截）⑤ 用户名/邮箱全局唯一（IStore 唯一索引语义） | ✅ 一阶段核心实现 |
| **游客** | 现状不变 | `createUser(guest=true)`，Identity 记 `guest:<deviceId>`；可与密码账号合并（§2.3） | ✅ 已有，补 Identity 记录 |
| **手机号验证码**（可选） | 输入手机号 → 发码 → 提交验证码 → 登录/注册 | ① 验证码 6 位数字，5 分钟有效，单号 60s 限发 1 条、24h 限 10 条 ② 码存内存（`Map<phone, {code, expiresAt, attempts}>`），错误 5 次作废 ③ **发送通道抽象 `SmsSender` 接口**：一阶段提供 `ConsoleSmsSender`（验证码打印到服务端日志，联调用），生产接阿里云/腾讯云 SMS 只需换实现 ④ 手机号格式校验（中国大陆 `1[3-9]\d{9}`，可扩展国际区号） | ✅ 实现核心流程；真实短信发送为部署配置项 |
| **微信**（可选） | OAuth2 标准流程：跳转授权页 → 带 `code` 回调 → 服务端用 code+secret 换 `openid/unionid` → 按 unionid 查/建账号 | ① **`WxClient` 接口**抽象（`codeToSession()`），一阶段提供 `MockWxClient`（本地模拟返回固定 openid），生产填 AppID/Secret 即生效 ② 只取 openid/unionid/昵称/头像，不碰支付权限 ③ Web 扫码与 App 内拉起微信共用同一回调 | ✅ 实现完整流程（Mock 通道），真实凭据为部署配置 |
| **Apple ID**（可选） | 前端拿 `identityToken`（JWT）→ 服务端验签 → 取 `sub` 为唯一标识 | ① 验签用 Apple 公钥（JWKS，缓存 24h）② 一阶段提供 `MockAppleVerifier` ③ iOS 端（暂缓阶段）接入后无需改服务端 | ✅ 实现验签流程（Mock 通道） |
| **绑定/解绑** | 已登录账号追加 Identity | 手机号/微信/Apple 各自唯一；解绑前必须至少保留 1 个可登录方式 | ✅ |

### 2.3 游客账号合并（防数据丢失的关键体验）

用户先以游客身份玩了若干局（有战绩），后来想用手机号登录：

```
游客 u_123（战绩 30 场）──绑定手机号──▶ 身份合并
  1. 校验该手机号从未注册 → 直接给 u_123 追加 phone Identity，userId 不变，战绩保留
  2. 该手机号已有账号 u_456 → 数据合并：
     - 战绩/段位：两份取「更活跃」的一份为基底，另一份的场次数累加（不回滚负向记录）
     - 对局记录/回放：userId 批量改指向 u_456（IStore 提供 mergeUsers(fromId, toId)）
     - 在线会话：u_123 的会话全部踢下线（提示重新登录）
     - 原 u_123 的 guest Identity 标记 merged → 指向 u_456
  3. 合并操作幂等（重试不产生二次合并），日志完整记录
```

**D4：合并方向恒为「游客 → 正式账号」**，且要求游客侧提供绑定凭证（验证码/OAuth），不要求双向确认邮件（游戏场景风险低）。合并是唯一可能丢/重数据的操作，因此：① 只允许登录态下主动触发 ② 服务端记录合并审计日志。

---

## 三、数据模型（IStore 扩展）

```ts
/** 登录方式凭据（一个用户可绑定多种） */
interface UserIdentityRecord {
  id: string;               // identity_id
  userId: string;           // 所属账号
  kind: "PASSWORD" | "PHONE" | "WECHAT" | "APPLE" | "GUEST";
  /**
   * 该方式的唯一键：PASSWORD=用户名（`u:张三`）或邮箱小写（`e:a@b.c` 前缀区分）；
   * phone=E.164；wechat=unionid；apple=sub；guest=deviceId
   */
  externalId: string;
  /** 仅 PASSWORD 身份使用：scrypt 哈希 `hash:salt`（16B 随机盐），绝不存明文 */
  secretHash?: string;
  /** 手机号仅存后四位用于展示，完整号码单独加密存储（可选，一阶段不存原文） */
  display: string;          // "138****1234" / 微信昵称
  createdAt: number;
  mergedInto?: string;      // 游客合并后指向新 userId
}

/** 账号主档 */
interface UserProfileRecord {
  userId: string;
  nickname: string;
  avatarUrl?: string;
  isGuest: boolean;         // 是否仍是纯游客（无任何正式 Identity）
  createdAt: number;
  /** 账号级封禁/限流（预留运营能力） */
  status: "ACTIVE" | "BANNED";
}

/** 会话 token（D2） */
interface SessionRecord {
  token: string;            // 随机 128bit，哈希后存储
  userId: string;
  createdAt: number;
  expiresAt: number;        // 默认 7 天；滑动续期
  deviceLabel?: string;     // "Web-Chrome" / "iOS-…"，多端登录管理用
}

/** 段位（Phase 1.5 计算，Phase 2 用于匹配分桶） */
interface RankRecord {
  userId: string;
  points: number;           // 段位分
  tier: Tier;               // 青铜→白银→黄金→铂金→钻石→大师→雀圣（每段 3 小级）
  seasonId: string;         // 赛季（重置用）
}
```

**IStore 新增接口**（内存实现随包提供，签名与现有 `updateNickname` 风格一致）：

```ts
// 身份
createIdentity(userId, kind, externalId, display): UserIdentityRecord
findIdentity(kind, externalId): UserIdentityRecord | null
listIdentities(userId): UserIdentityRecord[]
removeIdentity(identityId): void            // 解绑（校验至少留一个）
markIdentityMerged(identityId, intoUserId): void
// 账号
getProfile(userId): UserProfileRecord | null
updateProfile(userId, patch): UserProfileRecord | null
// 会话
createSession(userId, deviceLabel?): SessionRecord
getSessionByToken(token): SessionRecord | null   // 内部存哈希
revokeSession(tokenHash): void
revokeAllSessions(userId): void
listSessions(userId): SessionRecord[]
// 合并
mergeUsers(fromUserId, toUserId): MergeResult
// 段位
getRank(userId): RankRecord | null
applyRankDelta(userId, delta, seasonId): RankRecord
```

---

## 四、协议扩展（`GC_*` 消息，保持现有 Envelope 风格）

| MsgType | 方向 | payload | 说明 |
| --- | --- | --- | --- |
| `GC_AUTH_REQ`（扩展） | C→S | `{ mode: "GUEST"\|"TOKEN", nickname?, token?, deviceId? }` | 现有字段兼容：不传 mode 视为 GUEST/TOKEN |
| `GC_REGISTER_REQ` | C→S | `{ account: "用户名或邮箱", password, nickname? , guestUserId? }` | **注册即登录**；account 以 `@` 判定按邮箱处理否则按用户名；带 guestUserId 时先执行游客合并再建 PASSWORD 身份 |
| `GC_REGISTER_RESP` | S→C | `{ ok, userId, token, nickname, error? }` | 与 AUTH_RESP 同构，客户端可复用后续流程 |
| `GC_PASSWORD_LOGIN_REQ` | C→S | `{ account, password }` | 用户名或邮箱 + 密码登录 |
| `GC_PASSWORD_LOGIN_RESP` | S→C | `{ ok, userId, token, nickname, error? }` | 连续失败触发账号锁定（§安全要点） |
| `GC_PASSWORD_CHANGE_REQ` / `_RESP` | C↔S | `{ oldPassword, newPassword }` / `{ ok, error? }` | 登录态修改密码（改后撤销其它会话，保留当前） |
| `GC_SMS_SEND_REQ` | C→S | `{ phone: "138…", scene: "LOGIN"\|"BIND" }` | 发验证码；限流后返回错误码（可选通道） |
| `GC_SMS_SEND_RESP` | S→C | `{ ok, intervalSec?, error? }` | |
| `GC_PHONE_LOGIN_REQ` | C→S | `{ phone, code, guestUserId? }` | 带 guestUserId 表示「游客→正式」绑定+合并 |
| `GC_PHONE_LOGIN_RESP` | S→C | `{ ok, userId, token, nickname, isNew?, error? }` | |
| `GC_OAUTH_LOGIN_REQ` | C→S | `{ provider: "WECHAT"\|"APPLE", code?, identityToken?, guestUserId? }` | 微信传 code；Apple 传 identityToken |
| `GC_OAUTH_LOGIN_RESP` | S→C | 同 PHONE_LOGIN_RESP | |
| `GC_BIND_LIST_REQ` / `_RESP` | C↔S | / `{ identities: [...] }` | 已绑定的登录方式 |
| `GC_BIND_REQ` / `_RESP` | C↔S | `{ provider, phone?/code?/identityToken? }` | 登录态下追加绑定 |
| `GC_UNBIND_REQ` / `_RESP` | C↔S | `{ identityId }` | 解绑 |
| `GC_SESSION_LIST_REQ` / `_RESP`、`GC_SESSION_REVOKE_REQ` | C↔S | / `{ tokenHash }` | 多端登录管理 |
| `GC_PROFILE_REQ` / `_RESP` | C↔S | / `{ profile, rank, stats }` | 个人中心聚合查询 |

兼容性：现有 `GC_AUTH_REQ` 不传 `mode` 时走原逻辑，客户端可**渐进升级**，旧版本不受影响。

---

## 五、服务端模块结构（沿用现有分层）

```
services/game-center/src/
├── auth/
│   ├── auth-service.ts        # AuthCoreService：注册/登录/绑定/合并 业务逻辑（纯逻辑，依赖 IStore + 通道接口）
│   │                          # 含 passwordRegister()/passwordLogin()（默认方式）与游客合并
│   ├── sms/
│   │   ├── sms-sender.ts      # interface SmsSender { send(phone, code): Promise<void> }
│   │   ├── console-sender.ts  # 一阶段：打印到日志（联调）
│   │   └── sms-rate-limiter.ts# 60s/条、24h/10条、手机号黑名单
│   ├── oauth/
│   │   ├── wechat-client.ts   # interface WxClient { codeToSession(code) }
│   │   ├── mock-wechat.ts     # 一阶段 Mock
│   │   ├── apple-verifier.ts  # interface AppleVerifier { verify(identityToken): Promise<{sub}> }
│   │   └── mock-apple.ts
│   ├── password.ts            # 密码哈希（scrypt）/校验/强度要求/登录锁定计数
│   ├── verification-codes.ts  # 验证码生成/校验/防爆破（内存，TTL 5min，可选通道）
│   └── token-service.ts       # 会话签发/校验/续期（token 哈希存储）
├── rank/
│   └── rank-service.ts        # 段位计算（见 §七）
└── store/
    └── store.ts               # IStore 扩展（§三）
```

**安全要点**：
0. **密码安全（默认通道）**：scrypt 加盐哈希（每账号独立盐），数据库不存明文；日志与响应永不输出密码；强度要求 ≥8 位且含字母（建议数字+字母组合，不强制特殊字符以降低遗忘率）；登录失败统一文案防枚举；改密码后撤销其它会话。
1. **验证码防爆破**：同一 token 会话校验错误 5 次作废该验证码；同一手机号 1 小时内错 10 次，锁定 30 分钟。
2. **token 处理**：仅存 SHA-256 哈希；日志/响应中永远不输出完整 token；过期滑动续期（剩余 <2 天时自动续到 7 天）。
3. **第三方凭据**：AppSecret/微信凭据只从环境变量读取（`config/env/.env.production.example` 增加 `WX_APPID/WX_SECRET`、`SMS_PROVIDER` 等），不进代码库。
4. **限流**：`GC_SMS_SEND_REQ` 按连接 + 按手机号双重限流，防止短信轰炸（成本风险）。
5. **注册风控预留**：同 deviceId 短期创建多个游客账号的告警字段（一阶段只记录不拦截）。

---

## 六、客户端流程（apps/client-web）

```
打开页面
  ├─ localStorage 有 token ──▶ GC_AUTH_REQ(TOKEN) ──▶ 成功 → 进大厅（现状流程不变）
  │                                        └─ 失效 → 弹登录面板（游客按钮置顶）
  └─ 无 token ──▶ 登录面板：
        [账号密码]（默认主面板）：注册（用户名/邮箱+密码+昵称）与登录双 Tab；注册时若当前是游客则自动合并战绩
        [游客一键进入]（次级按钮，保留"先玩起来"）
        [手机号登录]（可选）→ 手机号+验证码 → GC_PHONE_LOGIN_REQ（携带当前 guestUserId 合并战绩）
        [微信登录]（可选）→ 跳转/拉起 → 回调 code → GC_OAUTH_LOGIN_REQ
        [Apple 登录]（可选）→ identityToken → GC_OAUTH_LOGIN_REQ
个人中心（大厅右上角头像）：
  昵称/头像编辑（已有昵称接口，扩展头像）
  已绑定方式管理（绑定/解绑）
  多端会话管理（踢出其它设备）
  段位/战绩看板（现有 stats + 新段位）
```

客户端改动集中在 `network/game-client.ts`（新增 register/passwordLogin/changePassword 等请求方法）与登录面板（默认账号密码 Tab）、个人中心（改密码入口）；牌桌与对局流程零改动。

---

## 七、段位规则（Phase 1.5 一并落地）

| 项 | 规则 |
| --- | --- |
| 段位分 | 排位赛胜利 +25 / 失败 −15；双下额外 +5；过 A 额外 +10；负分保底 0 |
| 段位表 | 青铜 0-599、白银 600-1099、黄金 1100-1599、铂金 1600-2099、钻石 2100-2599、大师 2600-3099、雀圣 3100+（每段内以分数排序显示小级） |
| 新号 | 初始 0 分 = 青铜 III；首 10 场为定级赛，胜负分 ×2 |
| 赛季 | `seasonId` 标记；赛季重置只重算 tier（分折半取整），战绩累计字段不清零 |
| 只算排位 | 与现有 `ranked` 字段口径一致；休闲/人机局不影响段位 |

---

## 八、测试策略（延续现有分层）

| 层 | 用例 |
| --- | --- |
| 验证码 | 生成/校验/过期/错误 5 次作废/限流（60s、24h、锁定） |
| 手机号登录 | 新号注册即登录；老号直接登录；验证码错误；已锁号码 |
| OAuth | Mock 微信/Apple：新号、老号、重复 code 拒绝、伪造 token 拒绝 |
| 绑定 | 绑定唯一性（同手机号第二个账号拒绝）、解绑保留至少一种方式、绑定到游客不合并数据 |
| **合并** | 游客战绩并入正式号（userId 不变、replay/stats 指向迁移、幂等重试、旧会话全部失效、原 Identity 标记 merged） |
| 会话 | 多端登录、过期、续期、踢出指定端、哈希存储（明文不落盘） |
| 段位 | 升降级边界（599→600 升段）、负分保底、定级赛 ×2、赛季折半 |
| 协议 | 新 GC_* 消息编解码、未知 mode 兼容旧客户端 |
| E2E | 游客玩 1 局 → 绑定手机号 → 重新登录 → 战绩/对局记录仍在 |

---

## 九、实施切分与工作量预估

| 阶段 | 内容 | 预估 |
| --- | --- | --- |
| **1. 账号内核** | 数据模型 + IStore 扩展 + AuthCoreService（**账号密码注册/登录（默认）** + 游客绑定 + 合并）+ 协议扩展 + 网关消息；手机号验证码与 OAuth 通道后置 | 2~3 天 |
| **2. 客户端** | 登录面板（游客/手机号）、个人中心（资料/绑定/会话管理）、token 失效处理 | 1.5~2 天 |
| **3. 段位** | RankService + 结算挂钩（对局结束已有 onMatchEnded 入口）+ 展示 | 1 天 |
| **4. 可选通道** | 手机号验证码（SMS Mock）、微信/Apple 抽象接口 + Mock 实现 + 真实凭据配置位（真实联调需运营提供资质） | 1 天 |
| **5. 加固** | 限流、锁定、审计日志、部署文档与 env 模板更新 | 0.5~1 天 |

合计约 **6~8 个工作日**。手机号验证码的真实短信通道与微信/Apple 真实资质属于**部署配置**，不影响代码交付（Mock 通道下全部流程可测试）。

---

## 十、需要确认的决策点（默认按推荐项执行，记录于 DECISIONS.md）

| # | 问题 | 可选项 | 推荐 |
| :-: | --- | --- | --- |
| Q0 | **默认登录方式** | ① 用户名/邮箱+密码 ② 手机号验证码 ③ 仅游客 | **①**（无需短信资质、无第三方依赖、注册成本最低；用户名与邮箱均可注册与登录） |
| Q1 | 手机号短信通道（可选） | ① 接真实 SMS ② Console Mock（验证码打印到服务端日志） | **②**（一阶段联调，无需运营资质；生产换实现即可） |
| Q2 | 微信/Apple（可选） | ① 真实凭据 ② Mock 通道 | **②**（同上） |
| Q3 | 游客数据合并方向 | ① 游客→正式 ② 询问用户选择 | **①** |
| Q4 | token 有效期 | ① 7 天滑动 ② 24h 短会话 | **①**（游戏场景重连频繁，短会话体验差） |
| Q5 | 段位是否本阶段上线 | ① 一并实现 ② 只留表结构 | **①**（数据已齐：ranked 胜负/双下/过 A，计算简单） |
| Q6 | 头像 | ① 自定义上传（需对象存储）② 预置头像选择 | **②**（一阶段无对象存储依赖） |
