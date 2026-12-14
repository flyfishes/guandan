针对 **Android** 与 **iOS** 客户端在牌局进行中切入后台（App Switch / 锁屏）**或**切换网络（Wi-Fi ↔ 5G/4G）的场景，以下结合现有的 `Game Center`（WebSocket 信令）、`PlayCenterEngine`（状态机与快照 `seqNo`）、对局纪元号（`epoch`）以及 `Client Host`（WebRTC `RTCDataChannel` P2P 直连，仅移动端 / `Server Host` 兜底）架构，给出完整的客户端处理流程。

## 一、 移动端生命周期与网络变化触发点

在移动设备上，切后台与切网不会立刻抛错，往往表现为**底层 Socket/ICE 静默挂起或 IP 变更**，因此客户端需同时监听**系统生命周期**与**链路健康度**：

- **Android 端**

  - **生命周期**：监听 `ProcessLifecycleOwner`（`ON_STOP` 进后台、`ON_START` 回前台）；后台超过宽限期时暂停非必要渲染，但保持信令/心跳状态标记。
  - **网络切换**：注册 `ConnectivityManager.NetworkCallback`（`onAvailable` / `onLost` / `onCapabilitiesChanged`），在 Wi-Fi 与蜂窝网切换时立即标记链路处于“迁移/探测中”，避免盲目连发超时请求。
- **iOS 端**

  - **生命周期**：监听 `UIApplication.didEnterBackgroundNotification` 与 `UIApplication.willEnterForegroundNotification`（以及 Scene 生命周期）；iOS 切后台后网络套接字与 WebRTC 连接极易被系统挂起或回收，回前台必须执行主动健康检查与重连/追帧。
  - **网络切换**：使用 `NWPathMonitor` 监听路径变更，检测到接口切换时触发链路重探测与重连。

> **端类型约束**：只有 Android / iOS 客户端可以担任 `Client Host`；Web 端始终作为 Peer 接入 `Server Host`。因此本节关于“本机是 Client Host”的分支只出现在移动端。

## 二、 三阶段客户端处理流程

### 阶段一：切入后台与切网瞬间（保护现场 + 降低干扰）

1. **保存本地视图与最后同步位置**：记录当前已应用的纪元号 `localEpoch` 与事件序号 `localSeqNo`、最近收到的快照 `lastSnapshot`，以及玩家当前选牌状态（若尚未提交）。
2. **区分“普通 Peer”与“当前 Client Host”**：

   - **若本机是普通 Peer 或 Server 客户端**：暂停本地出牌倒计时动画的视觉跳动（实际权威倒计时由 Host/Server 维护），断开或挂起已失效的 WebSocket/WebRTC 通道；若处于行牌轮次且长时间无法恢复，由 Host 按既有超时/托管策略处理，避免界面卡死。
   - **若本机是当前 `Client Host`**：

     - 切网（如 Wi-Fi 切 5G）时，本机 `PlayCenterEngine` 内存状态仍在，但原有 WebRTC `ICE` 候选地址可能失效，需立即触发 **ICE Restart** 并向 Game Center 重报网络探测；若连续重连失败，则主动上报主机异常（`HOST_RESIGNED`），交由 Game Center 触发 **Host 迁移**。
     - iOS/Android 切入后台后若系统挂起进程或断开连接，Game Center 检测到心跳丢失后会按既定 **Host 迁移** 流程重新探测剩余真人、选出新 Host 或回退至云端 `Server Host`。

### 阶段二：回到前台或新网络就绪后的断线重连

1. **重连 Game Center 控制面（WSS）**：

   - 携带 `userId`、`roomId`、`matchId` 与上次会话凭证重新建立 WebSocket 连接，恢复房间与信令通道。
   - 若切换了网络（如 Wi-Fi → 5G），重新发起轻量网络探测（`NET_PROBE_REPORT_REQ`），更新本机可达性与延迟信息。
   - **先查询当前纪元号**：向 Game Center 询问本局当前的 `epoch` 与最新选举结果（**注意**：在离开期间，原 `Client Host` 可能已经断线迁移，切勿死等旧 Host）。
2. **重建 Play Center 对局面（按当前最新选举结果）**：

   - **若当前为 `SERVER` 模式**：连接云端 Play Center WebSocket，发送 `PC_JOIN_SESSION_REQ(last_epoch, last_seq_no)`。
   - **若当前为 `CLIENT_P2P` 模式**：

     - 若本机被选为新 Host（或原 Host 仍在且自己为 Peer），通过 Game Center 转发 `SDP / ICE` 重建 `RTCPeerConnection` 与 `RTCDataChannel`；通道打开后立即发送 `PC_JOIN_SESSION_REQ(last_epoch, last_seq_no)`。

### 阶段三：状态追帧与 Client Host 迁移同步

#### 1. 断线重连追帧（按 `(epoch, seqNo)` 比较）

对局引擎收到 `PC_JOIN_SESSION_REQ(last_epoch, last_seq_no)` 后按以下规则对齐状态：

- **同一纪元、增量可追**：若 `last_epoch == 当前 epoch` 且 Host 保留了 `last_seq_no` 之后的增量事件，按 `seqNo` 升序重放增量事件，客户端逐条应用。
- **纪元已变化或增量窗口已过期**：直接下发最新权威快照 `PC_GAME_SNAPSHOT`（含当前 `roundState`、级牌、各家剩余牌数、己方手牌、桌面压制牌型、当前轮次与剩余倒计时、`epoch` 与 `seqNo`）。
- **客户端应用规则**：按 `(epoch, seqNo)` 字典序比较，仅当 incoming 严格大于本地已应用位置时才覆盖本地状态；`epoch` 小于本地的消息一律丢弃（旧 Host 残留）。覆盖后立即刷新纵列理牌区、进还贡弹窗、托管角标与倒计时。

#### 2. Client Host 迁移时的客户端协同

当原 `Client Host` 掉线或切网失联触发迁移时，在线客户端按以下步骤完成接管：

1. **上报恢复数据**：其余在线真人客户端在收到 `HOST_MIGRATE_START_NOTIFY` 后，立即向 Game Center 上报 `RECOVERY_SHARE_REPORT`，内容包括本端已应用的 `epoch` 与 `seqNo`、本端视角快照，以及本端在发牌阶段留存的各家手牌密文份额（格式见《arch-net.md》第一节 E 小节）。
2. **重新探测连通性**：收到 `NET_REPROBE_REQ` 后，剩余真人之间重新进行一轮轻量 P2P 探测并上报；Game Center 据此重新选举，**不复用开局时的探测数据**。
3. **进入迁移过渡态**：客户端 UI 弹出轻量提示（如“正在切换对局主机，请稍候…”），暂停本地倒计时展示，锁定重复出牌点击。
4. **接收迁移完成通知并接管**：

   - Game Center 仲裁出权威恢复基线（同一纪元内 `seqNo` 最大者），签发新纪元号 `epoch + 1`，并下发 `HOST_MIGRATE_COMPLETE_NOTIFY(new_epoch, host_mode, host_user_id)`。
   - **若本机成为新 Host**：先向 Game Center 确认新纪元（围栏确认），再在本地激活 `PlayCenterEngine`：载入权威恢复数据，解密各家手牌并重放事件得到当前手牌，将原失联 Host 座位标记为托管/离线；与其余在线 Peer 建立 `RTCDataChannel` 后广播新纪元的初始快照。
   - **若本机为 Peer / Server 客户端**：连上新 Host 或云端 Play Center，接收新纪元的 `PC_GAME_SNAPSHOT`，把本地 `epoch` 更新为新值、`seqNo` 重置为快照序号，解除迁移提示并恢复正常出牌与倒计时。
5. **原 Host 回归**：原 Host 恢复联网后收到 `HOST_MIGRATE_COMPLETE_NOTIFY`，得知纪元已变化，**丢弃本地旧状态**，以普通 Peer 身份重新加入；其座位此时处于托管状态，玩家可手动取消托管继续游戏。

## 三、 关键状态与异常兜底对照

| **场景 / 异常** | **客户端行为** | **体验与一致性保障** |
| --- | --- | --- |
| **短时间切网（< 2s）并连上** | WSS 重连 + WebRTC ICE Restart + 按 `(epoch, seqNo)` 请求追帧 | 牌桌无缝续玩，不丢失当前局进度 |
| **切后台期间本局已结束或进入下一局** | 收到最新 `PC_GAME_SNAPSHOT` 后直接跳转到对应阶段（如进还贡、下一局或结算页） | 避免卡在旧轮次或重复触发已完成的动作 |
| **迁移期间收到滞后旧消息** | 校验 `epoch < localEpoch` 或（同纪元下）`seqNo <= localSeqNo` 直接丢弃 | 杜绝旧主机残留包覆盖新主机状态 |
| **原 Host 恢复后试图继续广播** | 其持有旧纪元票据，所有 Peer 拒绝其消息；Game Center 向其下发迁移完成通知 | 旧 Host 无法覆盖新状态，只能以 Peer 身份回归 |
| **多次重连仍无网络** | 提示“网络连接已断开”，提供“返回大厅”与“手动重连”入口，避免死循环高频重连耗电 | 保护移动端电量与系统资源 |
