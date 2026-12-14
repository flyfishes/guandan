# Debian 12 一键部署指南（Game Center + Play Center + Web）

> 目标：在一台全新的 Debian 12 (bookworm) 服务器上，把掼蛋平台（Game Center + Play Center SERVER 模式 + Web 静态资源，单容器）跑起来并可通过浏览器访问。
> 三条脚本，按顺序执行。

## 0. 前提

| 项 | 要求 |
| --- | --- |
| 服务器 | Debian 12，1C2G 起步（推荐 2C4G），能访问外网（或走代理） |
| 域名（可选） | 需 HTTPS 时准备一个解析到服务器 IP 的域名；无域名可用 `--http-only` |
| 本机 | 开发机可 `ssh` 到服务器（脚本用 rsync/ssh） |
| 端口 | 3000（服务）、80/443（反代，可选）、22（SSH） |

## 1. 服务器初始化（root，一次性）

把仓库中的三个脚本上传到服务器任意目录（或在服务器上 git clone 本仓库），然后：

```bash
sudo bash deploy/provision-debian12.sh
```

该脚本完成：基础工具、时区、内核调优（长连接友好）、**Docker Engine + Compose 插件**、
部署专用用户 `deploy`（加入 docker 组、复制 SSH 公钥）、防火墙（放行 22/80/443/3000）、
logrotate、`/opt/guandan` 部署目录。

## 2. 部署服务

### 方式 A：服务器可访问 npm（推荐，最简单）

在本机执行（脚本会把源码 rsync 到服务器并在服务器上容器内构建）：

```bash
bash deploy/deploy-to-debian12.sh --host <服务器IP> --mode build
```

或在服务器上（`/opt/guandan` 目录，deploy 用户）直接：

```bash
bash deploy/deploy-server.sh --mode build --pull   # --pull 先 git 拉最新代码
```

### 方式 B：服务器无法访问 npm（离线）

本机先构建，再连产物一起传输（服务器容器内无需联网）：

```bash
bash deploy/deploy-to-debian12.sh --host <服务器IP> --mode offline
```

脚本会在本机执行 `pnpm build && pnpm build:web`，随后 rsync 源码 + `node_modules` + 各包 `dist`
到服务器，并在服务器上构建 `runtime-offline` 镜像（见 deploy/Dockerfile 的 B 阶段）。

### 环境变量

首次部署会自动生成 `/opt/guandan/.env.production`：

```
PLAY_ENDPOINT=ws://<服务器IP>:3000/ws/play   # 客户端实际连接的对局地址
PUBLIC_PROTO=ws
PUBLIC_HOST=<服务器IP>:3000
```

**重要**：通过域名/HTTPS 反代对外发布时，必须改为：

```
PLAY_ENDPOINT=wss://你的域名/ws/play
PUBLIC_PROTO=wss
PUBLIC_HOST=你的域名
```

修改后执行 `docker compose -f docker-compose.runtime.yml up -d --force-recreate` 重启生效。

## 3.（可选）HTTPS 反向代理

```bash
# 有域名：自动签发 Let's Encrypt 证书 + WSS 反代 + 更新 .env.production 并重启容器
sudo bash deploy/setup-reverse-proxy.sh --domain game.example.com --email me@example.com

# 无域名：仅 80 端口 HTTP 反代（客户端用 ws://IP 访问）
sudo bash deploy/setup-reverse-proxy.sh --http-only
```

反代要点已内置：`/ws` 与 `/ws/play` 走 WebSocket 升级头、`proxy_buffering off`、
`proxy_read_timeout 120s`、SPA 回退、`client_max_body_size 64k`。

## 4. 验证

```bash
# 服务器上
curl -s http://127.0.0.1:3000/healthz        # {"ok":true,"clients":0}
curl -s http://127.0.0.1:3000/ | grep title  # <title>掼蛋 · Guandan</title>
docker ps --filter name=guandan
docker logs -f guandan                       # 两个 WS 入口监听日志

# 本机/浏览器
http://<服务器IP>:3000                       # 游客直接进入大厅
# 创建房间 → 加 3 个电脑 → 自动开局
```

## 5. 日常运维

| 操作 | 命令 |
| --- | --- |
| 查看日志 | `docker logs -f guandan` |
| 重启 | `docker compose -f docker-compose.runtime.yml restart` |
| 停止 | `docker compose -f docker-compose.runtime.yml down` |
| 更新代码并重发 | 本机重跑 `deploy-to-debian12.sh`（或服务器上 `deploy-server.sh --mode build --pull`） |
| 健康检查 | `curl http://127.0.0.1:3000/healthz`（容器自带 HEALTHCHECK，`docker ps` 可见 healthy） |
| 备份 | 现阶段为内存存储（重启清空）；录像/战绩如需持久化见 deploy/README.md §8 |

## 6. 常见问题

| 现象 | 处理 |
| --- | --- |
| 页面能开但"进入牌桌失败" | `.env.production` 的 `PLAY_ENDPOINT` 不是客户端可达地址；改为 `wss://域名/ws/play` 并重启容器 |
| WebSocket 握手 400 | 反代缺 Upgrade 头（使用本仓库的反代脚本可避免）；或直连时端口未放行 |
| 容器反复重启 | `docker logs guandan` 查看报错；常见为端口占用（`ss -ltnp \| grep 3000`） |
| 服务器构建时 npm 超时 | 走代理：`deploy-server.sh` 会透传 `HTTP_PROXY/HTTPS_PROXY`；或改用 offline 模式 |
| 构建报 `ERR_PNPM_IGNORED_BUILDS: esbuild` | 已在仓库 `pnpm-workspace.yaml`（`allowBuilds: esbuild: true`）修复；若你的分支没有该行，手工补上后重试（pnpm 11 的键名是 `allowBuilds`，不是旧文档的 `onlyBuiltDependencies`） |
| 防火墙外网仍不通 | 云厂商安全组需另行放行 3000 或 80/443 |

## 7. 脚本一览

| 脚本 | 位置 | 作用 | 执行处 |
| --- | --- | --- | --- |
| `provision-debian12.sh` | deploy/ | 系统初始化 + Docker 安装 + 防火墙 + 部署用户 | 服务器（root，一次） |
| `deploy-server.sh` | deploy/ | 构建/离线构建 + 生成 compose + 启动 + 自检 | 服务器（deploy 用户） |
| `deploy-to-debian12.sh` | deploy/ | 本机一条命令推送并部署（build/offline 两种模式） | 本机 |
| `setup-reverse-proxy.sh` | deploy/ | Nginx 反代 + Let's Encrypt HTTPS + WSS | 服务器（root，可选） |
