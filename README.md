# Clip Bridge · 多用户个人双向剪贴板

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/cl1107/clip-bridge)

面向**获准使用的个人设备**的自托管多用户双向剪贴板，基于 **Cloudflare Workers Free + Static Assets + D1 + Cloudflare Access Free** 构建。

- 同一账号登录多台个人设备，双向手动发送文本、代码、静态截图（PNG / JPEG / WebP）或 **50 MiB 以内的文件**，按时间倒序同步。
- **双轨身份安全模型**：
  - 普通用户与管理员个人空间（`/`、`/api/v1/*`）：中文响应式**邮箱 + 密码**登录，**禁止公开注册**，服务端可撤销 HttpOnly 会话 Cookie，支持 **7 天空闲滑动续期 / 最长连续 30 天**（仅真实用户操作续期，后台轮询与隐藏标签页不续期）。
  - 唯一超级管理员后台与恢复入口（`/admin`、`/admin/api/*`）：由 **Cloudflare Access 邮箱一次性验证码** 独立保护，Worker 侧完整校验 RS256 签名、`iss`、`aud`、时效、`SUPER_ADMIN_EMAIL` 及 `(auth_issuer, auth_subject)` 主体绑定。
- 代码仓库公开，**数据严格私有且按账号强隔离**；任一关键认证或加密配置缺失时默认拒绝访问（Fail-Closed，HTTP `503`）。
- 个人轻量使用以 Cloudflare 增量费用 **0 元** 为目标。文本和图片仍只放在 D1；文件先加密再分块写入 **R2 免费额度**（10 GB 存储、无出站流量费）。不启用 Images、KV、Durable Objects 或付费 Worker。

> **合规与使用边界**：本工具仅适用于个人设备和明确获准双向传输的环境。网站可达或账号可登录均不代表组织已批准。本工具不会自动监控系统剪贴板、不会模拟键盘、不会绕过企业终端管控，也不提供公开分享链接。请仅传输允许存放在个人服务的低敏内容。

---

## 核心特性与安全边界

- **账号管理与权限隔离（`/admin`）**：
  - 唯一超级管理员由受信配置 `SUPER_ADMIN_EMAIL` 指定，不可通过接口提权，且禁止禁用超级管理员自身（防止自锁）。
  - 支持添加普通用户与初始临时密码（首次登录强制修改密码，改密前禁止访问剪贴板）、重置普通用户密码、禁用/启用账号、查看最近登录与在线设备会话并强制单设备或全部下线、自定义单用户条数/容量配额与默认/最长保留期限、查看全站及用户存储统计。
  - **隐私与恢复边界**：后台**不提供任何浏览他人剪贴板内容的接口**；密码仅保存随机 16 字节盐的 `PBKDF2-HMAC-SHA256`（50,000 次迭代，适配 Workers Free 10 ms CPU 预算）不可逆哈希。管理员重置普通用户密码后会立即撤销其全部会话、强制下次改密，并**保留该用户原有剪贴板历史记录**（未改密前禁止访问剪贴板；请通过私密渠道交付临时密码并提醒尽快修改）。用户自助修改密码与超管通过 Access OTP 恢复均保留本人历史记录并立即撤销旧会话。
  - **防历史数据接管**：普通账号授权严格以 D1 `users` 表为准，不再依赖全局 `ALLOWED_EMAILS`；既有 Access 账号按 `(auth_issuer, auth_subject)` 绑定原内部用户 ID，绝不凭相同邮箱接管历史数据。
- **会话与登录防护**：
  - 服务端存储会话令牌 SHA-256 哈希，HTTPS 下使用 `__Host-cb_session`（`HttpOnly; Secure; SameSite=Lax; Path=/`），所有写操作强制校验同源 `Origin`、`Sec-Fetch-Site` 与会话/管理员绑定的 `X-CSRF-Token`。
  - 登录失败按邮箱哈希与 IP 哈希双维度限流（默认 15 分钟内单邮箱 5 次、单 IP 20 次触发 429 锁定），对不存在/禁用账号执行等时伪校验并返回统一错误，防止账号枚举；敏感凭据与剪贴板正文绝不落日志。
- **应用层加密与图片安全**：
  - 正文、缩略图、主图均使用 Worker Secret `CLIP_ENC_KEYS` 托管的版本化密钥（HKDF + AES-GCM-256）和独立随机 96-bit nonce 加密，AAD 绑定 `userId|clipId|blobKind|expiresAt`（升级迁移完全兼容历史密文）。
  - **文件（≤ 50 MiB）** 按 1 MiB 分块加密后写入 R2（适配 Workers Free 的 10 ms CPU 预算，不把密文塞进 D1）。下载时按块取回，在浏览器拼成原文件；响应固定为 `application/octet-stream` 附件，不在页面内打开 HTML/SVG。文件名会去掉路径和控制字符。未完成的上传会在过期后清理，不计入配额。
  - 浏览器解码前校验 10 MiB / 1600 万像素上限，Canvas 重绘去 EXIF/GPS 并压缩（长边 ≤ 2560 px、主图 ≤ 1 MiB、缩略图 ≤ 32 KiB），二进制 `multipart/form-data` 上传；服务端严格校验静态 PNG/JPEG/WebP 魔数与尺寸（拒绝 SVG、GIF、APNG、动态 WebP 及伪装文件）。
  - 前端本地拦截疑似私钥、令牌、密码及数据库连接串；后台隐藏页面立即遮蔽预览，返回前台立即检查本地账号与有效期，按原轮询周期静默同步；退出或登录失效立即清屏、撤销 Object URL 并清理存储。

---

## 一键部署与环境变量配置

[官方部署向导](https://developers.cloudflare.com/workers/platform/deploy-buttons/) 可创建 Worker 和 D1。首次使用仍需授权 GitHub、绑定自定义域、设置 Access 管理路径策略和环境变量/密钥。

### 1. 最少前置条件

1. 一个 **Cloudflare Free** 账号（无需付费套餐。文件传输使用 R2 免费额度；不启用 KV / Durable Objects）。首次用命令行部署前创建存储桶：`npx wrangler r2 bucket create clip-bridge-files`。Deploy Button 会按 `wrangler.jsonc` 的 `FILES` 绑定准备同名桶。
2. 一个已托管在 Cloudflare DNS 的个人域名（用于绑定独立子域，如 `clip.example.com`）。
3. 在 Cloudflare Dashboard 启用 **Zero Trust（Free 方案）**，用于配置 `/admin` 管理员入口的 Access 邮箱一次性验证码。

### 2. 必填环境变量与密钥（缺任一项默认拒绝访问）

在 Worker 的 **Settings → Variables and Secrets** 中配置（仓库 `wrangler.jsonc` 使用 `"keep_vars": true` 保留控制台变量，日常重新部署不会覆盖或更换 Worker Secrets）：

| 名称 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `APP_ORIGIN` | 文本变量或 Secret | **必填** | 完整 HTTPS 源，例如 `https://clip.example.com`（拒绝其他域名或 `workers.dev` 访问） |
| `ACCESS_TEAM_DOMAIN` | 文本变量或 Secret | **必填** | Zero Trust 团队域名，例如 `your-team.cloudflareaccess.com` |
| `ACCESS_AUD` | **Secret** | **必填** | 保护 `/admin` 的 Cloudflare Access 应用 Audience (AUD) Tag |
| `SUPER_ADMIN_EMAIL` | 文本变量或 Secret | **必填** | 唯一超级管理员邮箱（须与 Access 白名单中的所有者邮箱一致） |
| `CLIP_ENC_KEYS` | **Secret** | **必填** | 应用层 AES-GCM-256 加密密钥（日常重部署切勿更换！） |

> 注：普通用户由超管在 `/admin` 后台添加并存入 D1，**不再依赖旧版 `ALLOWED_EMAILS` 变量**（若生产环境残留该变量可后续清理，不影响普通用户登录）。

**生成 `CLIP_ENC_KEYS`（仅首次生成，日常重部署请保持不变）**：

```bash
# 方式 A（最简，首次自动作为 v1 版本密钥）：
openssl rand -base64 32

# 方式 B（显式版本化 JSON，推荐用于后续密钥轮换）：
node -e 'const crypto = require("node:crypto"); console.log(JSON.stringify({ current: "v1", keys: { v1: crypto.randomBytes(32).toString("base64") } }));'
```

### 3. Cloudflare Access 路径配置（独立保护管理入口）

本系统将管理员页面、管理员 API 及管理员密码引导/恢复统一收敛在 `/admin` 路径前缀下：
- 管理员页面：`/admin`
- 管理员接口与恢复入口：`/admin/api/*`（`wrangler.jsonc` 已配置 `"run_worker_first": ["/api/*", "/admin/api/*"]`）

在 **Zero Trust → Access → Applications → Add an application → Self-hosted** 中：
1. **Application domain** 填写你的自定义子域（如 `clip.example.com`），**Path** 填写 `admin`（覆盖 `/admin` 及 `/admin/api/*` 全部子路径）。
2. **Identity providers** 仅勾选 **One-time PIN**（邮箱一次性验证码）。
3. **Policy** 创建 `Allow` 规则，Include 选择 **Emails**，**仅填写唯一超级管理员邮箱**（与 `SUPER_ADMIN_EMAIL` 一致）。
4. 复制应用的 **Application Audience (AUD) Tag** 填入 Worker Secret `ACCESS_AUD`。
5. 在 Worker 的 **Settings → Domains & Routes** 中绑定自定义域并保持 `workers.dev` 与 Preview URLs 关闭。

### 4. 部署流程（区分首次建库与已有生产升级）

> **Cloudflare Workers Builds 命令核对**：
> - **Build command**：`pnpm run build`（即 `vite build`）
> - **Deploy command**：**必须设为 `pnpm run deploy`**（即 `wrangler d1 migrations apply DB --remote -y && wrangler deploy`）。
> - 若沿用默认的 `npx wrangler deploy`，会**跳过 D1 迁移步骤**，导致缺表或升级失败。

#### 场景 A：全新首次部署（尚未建库）

- **方式 1（推荐）**：点击 **[Deploy to Cloudflare](https://deploy.workers.cloudflare.com/?url=https://github.com/cl1107/clip-bridge)**，向导会自动创建 D1 并绑定 `DB`，执行构建与全量迁移（`0001_init.sql` + `0002_multi_user.sql`）。
- **方式 2（手动连接 Workers Builds）**：先执行 `npx wrangler d1 create clip-bridge-db`（或在 Dashboard 创建名为 `clip-bridge-db` 的库），再设置 Build command 为 `pnpm run build`、Deploy command 为 `pnpm run deploy` 并部署。
- 配置上述 5 个环境变量/密钥与 `/admin` Access 应用后，访问 `https://<你的域名>/admin` 完成超管身份绑定并设置超管个人密码，再添加其他普通用户。

#### 场景 B：已有单用户全站 Access 生产环境的平滑升级、切换与回滚

**升级前切勿先撤销现有全站 Access，按以下顺序可零停机安全过渡并保留全部历史数据与密文：**

1. **核对现有 D1 绑定与部署命令**：
   - 在 Worker 的 **Settings → Bindings** 确认 `DB` 绑定指向已有生产库；若现有生产库名不是 `clip-bridge-db`，请先在你自己的部署分支 `wrangler.jsonc` 中对齐 `database_name`/`database_id`，切勿误建空库。
   - 在 **Settings → Builds & Deployments** 确认 **Build command** 为 `pnpm run build`，将 **Deploy command** 设为 `pnpm run deploy`。
2. **补齐配置但不动旧密钥**：
   - 在 **Settings → Variables and Secrets** 新增 `SUPER_ADMIN_EMAIL`（保持原有 `APP_ORIGIN`、`ACCESS_TEAM_DOMAIN`、`ACCESS_AUD`、`CLIP_ENC_KEYS` 不变）。
3. **部署新版代码与增量迁移 `0002_multi_user.sql`（此时全站 Access 仍开启）**：
   - 触发部署，`pnpm run deploy` 自动执行增量迁移 `0002_multi_user.sql`，保留所有既有 `users.id`、`clips`、`clip_blobs` 与配额计数。
4. **全站 Access 保护下完成管理员引导与回归验证**：
   - 访问 `https://<你的域名>/admin`，系统通过现有 Access JWT 验证超管身份并自动绑定到你的既有 `user.id`（不新建重复用户、不丢失历史剪贴板）。
   - 在 `/admin` 的「超级管理员密码引导与恢复」中设置你的个人密码并勾选登录个人空间，随后打开 `/` 验证历史文本与图片记录均可正常解密查看。
   - 可在 `/admin` 先添加一名测试普通用户。
5. **切换 Access 范围（推荐原地收窄，保持 `ACCESS_AUD` 不变）**：
   - 在 Cloudflare Zero Trust Dashboard 中打开原有全站 Access 应用，将其 **Path** 从空/全站收窄为 `admin`（覆盖 `/admin` 与 `/admin/api/*`），`Allow` 策略仅保留唯一超级管理员邮箱。原地收窄时 **`ACCESS_AUD` 保持不变**，无需修改 Worker Secret。
   - 若改用新建独立 `/admin` Access 应用，请先确认新应用生效并更新 `ACCESS_AUD` 后，再移除旧的全站策略。
6. **上线后核验清单**：
   - 无痕浏览器访问 `/`：应直接看到中文邮箱+密码登录页，且 `GET /api/v1/session` 返回 `401`。
   - 无痕浏览器访问 `/admin`：应被 Cloudflare Access 拦截；直接请求 `/admin/api/session` 返回 `401`。
   - 用普通用户邮箱+临时密码登录 `/`：应强制进入首次改密页，未改密前请求 `/api/v1/clips` 返回 `403`；改密后可正常收发文本/图片且完全看不到管理员记录，访问 `/admin/api/overview` 返回 `401`/`403`。
   - 用管理员邮箱+密码登录 `/`：可正常看到自己升级前的历史记录。
7. **应急回滚步骤**：
   - 若需立即收紧外部访问：在 Cloudflare Zero Trust Dashboard 重新启用全站 `/*` Access 策略（数秒生效，数据无损）。
   - 如需回退 Worker 代码版本：可在 Cloudflare Dashboard → Deployments 直接回滚至上一版本（`0002_multi_user.sql` 为纯增量列与新表，不破坏 `0001_init.sql` 结构与旧密文）。

---

## Cloudflare 免费额度与 CPU 限制说明

| 资源 | Cloudflare Free 官方限制 | Clip Bridge 内置保护与说明 |
|---|---|---|
| Workers 动态请求与 CPU | 100,000 次/日，单次 **10 ms CPU** | 静态资源由 Static Assets 直接交付，仅 `/api/*` 与 `/admin/api/*` 进入 Worker；活跃 15s / 空闲 60s / 隐藏暂停 + 多标签页合并轮询。密码散列采用 Web Crypto 原生 `PBKDF2-HMAC-SHA256`（50,000 次迭代 + 16 字节随机盐），本机 workerd 实测单次登录约 2–3 ms、自助改密（2 次散列）约 5 ms，留足 Workers Free 10 ms CPU 余量 |
| D1 读行数 | 5,000,000 行/日 | `/api/v1/sync` 仅查会话、用户修订号与全站统计，修订号未变不拉正文和缩略图 |
| D1 写行数 | 100,000 行/日 | 滑动续期对真实活跃写库做了 5 分钟节流，后台轮询与隐藏标签页绝不写库续期；每小时 Cron 分批清理过期记录、过期会话与登录限流桶 |
| D1 存储容量 | 账号合计 5 GB；单库 500 MB；单行 BLOB ≤ 2,000,000 字节 | 默认每人 100 条 / 50 MiB（管理员可按人调整）；全站有效载荷 250 MiB；单库 ≥ 350 MB 预警降频，≥ 400 MB 停止新增（保留读取与删除）；主图 ≤ 1 MiB |
| D1 恢复窗口 | Time Travel 提供 7 天恢复窗口 | 在线删除及重置密码清库立即移除数据行，但不等同于立即从底层备份擦除 |
| 日额度重置 | UTC 00:00 重置 | 存储预算 ≥ 70% 自动降频，≥ 90% 切手动模式并停止新增 |
| Cloudflare Access Free | 免费支持最多 50 席位 | 仅用于保护唯一超级管理员 `/admin` 入口，普通用户不占用 Access 席位 |

---

## 本地开发与验证

本仓库所有测试均在本地运行（基于 Miniflare / workerd 真实 D1、真实 RS256 Access JWT 与 PBKDF2 会话，**生产代码不含任何开发登录后门**）：

```bash
# 安装依赖（兼容 pnpm 9.x 与 pnpm 12.x）
pnpm install --frozen-lockfile

# 类型检查与前端构建
pnpm run check

# 本地 D1 增量迁移校验（0001 + 0002）
pnpm run migrate:local

# 运行安全、鉴权、隔离、配额、升级迁移、滑动续期与管理后台测试
pnpm test

# 运行真实浏览器端到端 E2E 实测
pnpm run test:e2e

# Wrangler 打包与配置干跑检查（不触发真实上线）
pnpm run dry-run
```
