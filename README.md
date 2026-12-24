# Clip Bridge · 个人双向剪贴板

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/cl1107/clip-bridge)

面向**获准使用的个人设备**的自托管双向剪贴板，基于 **Cloudflare Workers Free + Static Assets + D1 + Cloudflare Access Free** 构建。

- 同一账号登录多台个人设备，双向手动发送文本、代码或静态截图（PNG / JPEG / WebP），按时间倒序同步。
- 代码仓库公开，**数据严格私有且按账号强隔离**；未完成 Access 认证或加密密钥配置时，所有接口默认拒绝访问（Fail-Closed）。
- 个人轻量使用以 Cloudflare 增量费用 **0 元** 为目标（不启用 R2、Images、KV、Durable Objects 或付费 Worker）。

> **合规与使用边界**：本工具仅适用于个人设备和明确获准双向传输的环境。网站可达或个人邮箱可登录均不代表组织已批准。本工具不会自动监控系统剪贴板、不会模拟键盘、不会绕过企业终端管控，也不提供公开分享链接。请仅传输允许存放在个人服务的低敏内容。

---

## 核心特性

- **零信任个人身份登录**：通过 Cloudflare Access 邮箱一次性验证码 + 精确邮箱白名单保护独立自定义域名；Worker 侧使用 Web Crypto 完整校验 Access RS256 JWT 签名、`iss`、`aud` 与时效，固定身份源映射内部用户 ID，防止身份重建接管旧空间。
- **应用层分对象加密**：正文、缩略图、主图分别使用 Worker Secret 托管的版本化密钥（HKDF + AES-GCM-256）与独立随机 96-bit nonce 加密，AAD 绑定 `userId + clipId + blobKind + expiresAt`。
- **图片安全与前端压缩**：浏览器在解码前校验文件头与 1600 万像素上限，按 EXIF 方向重绘以移除 EXIF/GPS，限制长边 ≤ 2560 px、主图 ≤ 1 MiB、缩略图 ≤ 32 KiB，二进制 `multipart/form-data` 上传；服务端严格检验魔数、尺寸与静态格式（拒绝 SVG、GIF、APNG、动态 WebP 及伪装格式）。
- **防泄漏交互**：发送前标明「该账号下的所有登录设备可见」；本地拦截疑似私钥、令牌、密码、含凭据数据库连接串；后台隐藏页面立即遮蔽预览，返回前台先校验登录和有效期；退出或登录失效立即清空页面内容、撤销 Object URL 并清除草稿。
- **原子配额与幂等保护**：D1 单事务原子校验每人配额（100 条 / 50 MiB）、全站配额（有效载荷 250 MiB；单库 350 MB 预警、400 MB 停止新增）、频率限制（10 条/分钟、200 条/天），支持幂等去重与删除墓碑防复活，小时级 Cron 分批清理过期记录。

---

## 一键部署到 Cloudflare（官方按钮）

[官方部署向导](https://developers.cloudflare.com/workers/platform/deploy-buttons/) 可创建 Worker 和 D1。首次使用仍需授权 GitHub、指定自定义域、设置 Access 白名单和部署密钥。

### 1. 最少前置条件

1. 一个 **Cloudflare Free** 账号（无需升级付费套餐，不要开启 R2 / KV / Durable Objects）。
2. 一个已托管在 Cloudflare DNS 的个人域名（用于绑定独立子域，如 `clip.example.com`）。
3. 在 Cloudflare Dashboard 中启用 **Zero Trust（Free 方案）**，用于配置 Access 邮箱验证码登录。

### 2. 首次部署与已有 Workers Builds 项目核对（区分未建库 / 已绑定 D1）

建议先按第 3 步创建 Access 应用，记录域名、团队域名和 AUD，再按第 4 步生成并妥善保存加密密钥。部署向导若显示配置输入框，直接填入这四项。部署后只需补齐缺少的值并绑定域名。配置文件使用 `keep_vars: true` 保留控制台变量，且日常重部署不会覆盖或更换 Worker Secrets。

> **重要（Cloudflare Workers Builds 命令核对）**：
> - **Build command**：`pnpm run build`（即 `vite build`）
> - **Deploy command**：**必须设为 `pnpm run deploy`**（即 `wrangler d1 migrations apply DB --remote -y && wrangler deploy`）。
> - 若沿用默认的 `npx wrangler deploy`，会**跳过 D1 迁移步骤**，导致数据库虽已绑定但缺少业务表。

#### 场景 A：未建库的首次部署流程

- **方式 1（推荐）：使用官方 Deploy to Cloudflare 按钮**
  1. 点击 **[Deploy to Cloudflare](https://deploy.workers.cloudflare.com/?url=https://github.com/cl1107/clip-bridge)**，按引导关联 GitHub/GitLab 仓库（Cloudflare 会为你克隆一份仓库并接入 Workers Builds）。
  2. **自动创建并绑定 D1**：本仓库 `wrangler.jsonc` 不含任何账号特定 `database_id`，官方部署向导会自动识别 `DB` 绑定，在你的账号下新建 D1 数据库并回填 ID。
  3. **自动构建与幂等迁移**：向导执行 `build` 与 `deploy`（迁移命令按绑定名 `DB` 执行而非写死库名，`migrations/0001_init.sql` 与 `d1_migrations` 保证首次及后续重复部署幂等）。
- **方式 2：手动在 Workers Builds 连接仓库（未通过按钮自动建库）**
  1. **先创建 D1 数据库**：由于 `wrangler d1 migrations apply DB --remote -y` 要求目标库已存在，请先在 Cloudflare Dashboard（**Storage & Databases → D1**）创建名为 `clip-bridge-db` 的数据库，或本地执行 `npx wrangler d1 create clip-bridge-db`。
  2. 在 Workers Builds 设置 **Build command** 为 `pnpm run build`、**Deploy command** 为 `pnpm run deploy`（支持 Cloudflare 构建环境默认 `pnpm 9.x` 及本地 `pnpm 12.x` 的 `--frozen-lockfile` 安装）。
  3. 触发首次部署，自动执行 `0001_init.sql` 建表并部署 Worker。

#### 场景 B：已有 Cloudflare Workers Builds 项目（已建库 / 已绑定 D1）

**修改构建或部署命令前，请先核对现有生产 D1 绑定，切勿误建新库或切错库：**

1. 打开 Cloudflare Dashboard → **Workers & Pages → `<你的 Worker>` → Settings → Bindings**，确认绑定名 `DB` 对应的 D1 数据库名称与 ID。
2. **核对库名与配置一致性**：
   - 若现有库名即为 `clip-bridge-db`：直接沿用当前 `wrangler.jsonc` 即可，Wrangler 会按 `database_name` 复用该已有库，不会重复创建新库。
   - 若现有生产库使用了**其他自定义名称**：请先在你自己的部署仓库中将 `wrangler.jsonc` 的 `d1_databases[0].database_name`（及对应 `database_id`）改为该已有生产库，**不要**在库名不一致时直接运行 `wrangler deploy`，以免 `DB` 绑定被改指向新建的空库 `clip-bridge-db`。
3. **检查并更正 Deploy command**：
   - 进入 **Settings → Builds & Deployments**，确认 **Build command** 为 `pnpm run build`，将 **Deploy command** 从 `npx wrangler deploy` 改为 `pnpm run deploy`。
   - 若此前仅跑过 `npx wrangler deploy` 而未执行过迁移，改为 `pnpm run deploy` 后重新部署即可自动补齐表结构；若库内已有表与生产数据，`d1_migrations` 与 `IF NOT EXISTS` 语句保证迁移幂等，不会清空或覆盖既有数据。

#### 默认安全保护（Fail-Closed）

`wrangler.jsonc` 默认关闭了 `workers_dev: false` 和 `preview_urls: false`，且不包含任何账号凭据。在完成下述第 3、4 步配置前，所有 `/api/*` 请求都会自动拒绝（HTTP `503`），避免出现未受 Access 保护的公开入口。

### 3. 配置独立域名与 Cloudflare Access（必须）

1. **绑定自定义域名**：
   - 在 Cloudflare Dashboard → **Workers & Pages** → 打开部署好的 `clip-bridge` → **Settings → Domains & Routes** → 添加自定义域（例如 `clip.example.com`）。
   - 确认 `workers.dev` 与 Preview URLs 保持关闭状态（禁止未受 Access 保护的备用入口）。
2. **创建 Cloudflare Access 应用**：
   - 进入 **Zero Trust → Access → Applications → Add an application → Self-hosted**。
   - **Application domain** 填写刚才绑定的独立子域（如 `clip.example.com`，覆盖全部路径包括 `/` 与 `/api/*`）。
   - **Identity providers** 选择 **One-time PIN**（邮箱一次性验证码）。
   - **Policy** 创建 `Allow` 规则，Include 选择 **Emails**，仅填写你的个人邮箱（首版只放行站点所有者，后续可按需添加其他独立账号）。
   - 保存后，在应用概览页复制 **Application Audience (AUD) Tag**，并记录你的 Zero Trust 团队域名（`<your-team>.cloudflareaccess.com`）。

### 4. 配置环境变量与加密密钥（必须）

在 Worker 的 **Settings → Variables and Secrets** 中添加以下配置：

| 名称 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `APP_ORIGIN` | Secret 或文本变量 | **必填** | 完整 HTTPS 源，例如 `https://clip.example.com`（拒绝其他域名访问） |
| `ACCESS_TEAM_DOMAIN` | Secret 或文本变量 | **必填** | Zero Trust 团队域名，例如 `your-team.cloudflareaccess.com` |
| `ACCESS_AUD` | **Secret** | **必填** | 上一步复制的 Cloudflare Access AUD Tag |
| `CLIP_ENC_KEYS` | **Secret** | **必填** | 应用层加密密钥，生成方式见下方 |
| `ALLOWED_EMAILS` | 文本变量或 Secret | 可选 | 额外邮箱白名单（英文逗号分隔），作为 Access 之外的纵深防御 |

**生成 `CLIP_ENC_KEYS`（仅首次生成，日常重新部署不要更换）**：

```bash
# 方式 A（最简，首次部署自动作为 v1 版本密钥）：
openssl rand -base64 32

# 方式 B（显式版本化 JSON，推荐用于后续密钥轮换）：
node -e 'const crypto = require("node:crypto"); console.log(JSON.stringify({ current: "v1", keys: { v1: crypto.randomBytes(32).toString("base64") } }));'
```

**后续重复部署与密钥轮换**：
- 之后向你的克隆仓库推送代码触发 Workers Builds 重新部署时，`npm run deploy` 会自动执行幂等迁移并更新代码，**不会覆盖或重置已在 Cloudflare 托管的 Worker Secrets**。
- 如需主动轮换加密密钥，将 `CLIP_ENC_KEYS` 更新为包含旧版本与新版本的 JSON，例如：
  ```json
  {"current":"v2","keys":{"v1":"<旧32字节base64密钥>","v2":"<新32字节base64密钥>"}}
  ```
  待旧记录全部超过最长留存期（默认 24 小时，最长 7 天）后，再移除 `v1`。

---

## Cloudflare 免费额度与限制说明

按官方文档（2026-12-24 核对）估算，个人两台设备日常使用预计增量费用为 **0 元**，但需留意同账号下其他项目的共享用量：

| 资源 | Cloudflare Free 官方限制 | Clip Bridge 内置保护 |
|---|---|---|
| Workers 动态请求 | 100,000 次/日，单次 10 ms CPU | 静态资源由 Static Assets 直接交付，仅 `/api/*` 进入 Worker；活跃 15s / 空闲 60s / 隐藏暂停 + 多标签页合并轮询 |
| D1 读行数 | 5,000,000 行/日 | `/api/v1/sync` 按索引查询（用户修订号 + 全站统计），修订号未变时不拉正文和缩略图 |
| D1 写行数 | 100,000 行/日 | 每小时 Cron 小批清理，写入前按需回收过期项，刷新绝不写库 |
| D1 存储容量 | 账号合计 5 GB；单库 500 MB；单行含 BLOB ≤ 2,000,000 字节 | 每人 100 条 / 50 MiB；全站有效载荷 250 MiB；单库 ≥ 350 MB 预警降频，≥ 400 MB 停止新增（保留读取与删除）；主图 ≤ 1 MiB |
| D1 恢复窗口 | Time Travel 提供 7 天恢复窗口 | 在线删除立即移除数据行，但不等同于立即从底层备份擦除 |
| 日额度重置 | UTC 00:00 重置 | 达到应用存储预算 70% 自动放慢轮询，达到 90% 切换手动刷新并停止新增；账号级读写及请求用量需在 Cloudflare 控制台查看 |
| Cloudflare Access Free | 免费支持最多 50 席位 | 建议仅放行个人白名单邮箱，并为邮箱账号开启多因素验证 |

---

## 本地开发与验证

本仓库所有测试均在本地运行（基于 Miniflare / workerd 真实 D1 与 Web Crypto 加密/RS256 验签，**生产代码不含任何开发登录后门**）：

```bash
# 安装依赖
pnpm install

# 类型检查与前端构建
pnpm run check

# 本地 D1 幂等迁移校验
pnpm run migrate:local

# 运行后端安全、隔离、配额、幂等、图片校验与过期清理测试
pnpm test

# 运行真实浏览器双端 E2E 实测（需本机存在 Playwright Chromium 或设置 CHROMIUM_PATH）
pnpm run test:e2e

# Wrangler 打包与配置干跑检查（不触发真实上线）
pnpm run dry-run
```

---

## 目录结构

```text
migrations/
  0001_init.sql          # 幂等 D1 表结构、索引及原子配额/限流/防复活触发器
public/
  _headers               # 静态资源严格 CSP、nosniff、防嵌入与 no-store 响应头
src/
  shared/                # 前后端共享常量与严格 TypeScript 契约类型
  worker/                # Cloudflare Worker 后端（Access JWT 验签、AES-GCM 加密、二进制图片校验、D1 原子仓储）
  client/                # 中文响应式前端（压缩去 EXIF、本地凭据拦截、后台遮蔽、多标签页同步）
tests/                   # 单元/集成安全测试与 Playwright 浏览器端到端测试
wrangler.jsonc           # Workers + Static Assets + D1 + Cron 配置（无账号特定 ID，默认安全关闭公开预览）
```
