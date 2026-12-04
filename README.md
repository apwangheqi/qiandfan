# 一隅 · qi & fan

一个只给 qi 和 fan（以及被邀请的人）使用的私人小站。

- 欢迎页：`/`
- 登录页：`/login`
- 控制台：`/dashboard`（AI 工坊 + 4 个小程序）
- 管理后台：`/admin`（仅初始账号 qi、fan）
- 健康检查：`/healthz`

后端固定是 `tools/serve.mjs`，不是纯静态站点。
登录、权限和临时账号管理全部在 Node 后端完成。

---

## 技术栈

- Node.js 18+
- `pg`：连接 Neon PostgreSQL
- `bcryptjs`：bcrypt 密码哈希
- 无前端框架，原生 HTML / CSS / JS
- Render Web Service（免费版 512MB）
- Neon PostgreSQL（临时账号持久化）

---

## 本地启动

先安装依赖：

```bash
npm install
```

准备一个 Neon 数据库，复制连接串。
然后设置环境变量：

Windows PowerShell：

```powershell
$env:ADMIN_QI_USER="qi"
$env:ADMIN_QI_PASS="你的 qi 密码"
$env:ADMIN_FAN_USER="fan"
$env:ADMIN_FAN_PASS="你的 fan 密码"
$env:DATABASE_URL="postgresql://...neon.tech/neondb?sslmode=require"
node tools/serve.mjs
```

macOS / Linux：

```bash
ADMIN_QI_USER=qi ADMIN_QI_PASS='你的 qi 密码' \
ADMIN_FAN_USER=fan ADMIN_FAN_PASS='你的 fan 密码' \
DATABASE_URL='postgresql://...neon.tech/neondb?sslmode=require' \
node tools/serve.mjs
```

打开终端打印的地址，默认：

```text
http://127.0.0.1:4310
```

启动时会自动执行 `CREATE TABLE IF NOT EXISTS site_users (...)`。
建表 SQL 也在 [db/schema.sql](db/schema.sql)。

缺少账号变量或 `DATABASE_URL` 时，服务会拒绝启动。

---

## 账号与权限

主账号（固定管理员）来自环境变量：

- `ADMIN_QI_USER` / `ADMIN_QI_PASS`
- `ADMIN_FAN_USER` / `ADMIN_FAN_PASS`

主账号不写入数据库，角色固定为 `owner`。
临时账号写入 Neon `site_users` 表，`is_admin=false`，角色为 `temp`。

| 权限 | owner（qi / fan） | temp |
| --- | --- | --- |
| 进入 `/dashboard` | ✅ | ✅ |
| 进入 `/admin` | ✅ | ❌ 403 |
| 新增/删除临时账号 | ✅ | ❌ |

- 未登录访问 `/dashboard`、工坊、小程序或受保护资源，会跳 `/login`。
- 登录成功后跳 `/dashboard`。
- 没有注册页，也没有公开注册接口。
- 管理员后台只允许 qi、fan 进入。

---

## 临时账号与持久化

临时账号存在 Neon：

```sql
CREATE TABLE IF NOT EXISTS site_users (
  id SERIAL PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  is_admin BOOLEAN DEFAULT false,
  created_at TIMESTAMP DEFAULT now()
);
```

- 密码使用 bcrypt 哈希，不存明文。
- 接口不返回密码或哈希。
- 所有查询使用参数化 SQL。
- Render 休眠、重启、推送代码或重新部署后，临时账号仍在 Neon。
- 删除临时账号后，该账号的旧登录 Cookie 会失效。
- 临时账号不需要 Render 持久磁盘，也不依赖进程内存。

---

## 登录与会话

- 登录接口：`POST /login`
- 7 天免登，可通过 `AUTH_SESSION_DAYS` 调整（1–30）
- Cookie：`HttpOnly; SameSite=Lax; Secure`（HTTPS 下）
- HMAC 签名，不使用内存 session 表
- 初始账号会话不依赖数据库，Render 重启后仍有效
- 临时账号会话带数据库 id，每次请求确认账号仍存在
- 修改 qi/fan 密码会让所有旧会话失效

### 密码错误冷却

- 同一 IP 10 分钟内最多失败 8 次
- 第 9 次起进入冷却
- 冷却计数在内存中，服务重启后清零
- Render 上读取 `X-Forwarded-For` 中代理观察到的真实地址

---

## 控制台功能

- 🍅 番茄钟
- 📝 灵感便签
- 🍜 今天吃什么
- 🌧 声音避难所
- AI 工坊（给 AI 的小程序提示词）
- 深色模式
- 手机自适应

小程序数据仍然在浏览器 `localStorage` 中，不上传服务器。
账号只控制访问权限，不跨设备同步小程序数据。

---

## 添加小程序

```text
apps/
└─ water/
   ├─ index.html
   └─ app.json
```

刷新 `/dashboard` 即可出现。Node 服务会动态扫描 `apps/`。
也可以：

```bash
node tools/new-app.mjs water "喝水提醒" "每天八杯水，轻轻提醒你。" "💧"
```

---

## 部署到 Render

完整步骤见 [RENDER.md](RENDER.md)。

要点：

- 必须创建 **Web Service**，不能选 **Static Site**
- 区域：**Singapore**
- Build Command：`npm install`
- Start Command：`node tools/serve.mjs`
- Health Check Path：`/healthz`
- 环境变量：
  - `ADMIN_QI_USER=qi`
  - `ADMIN_QI_PASS=...`
  - `ADMIN_FAN_USER=fan`
  - `ADMIN_FAN_PASS=...`
  - `DATABASE_URL=...`
  - `AUTH_SESSION_DAYS=7`
  - `HOST=0.0.0.0`
- 不要设置 `PORT`，Render 会注入
- `render.yaml` 已包含以上配置

---

## 文件地图

```text
yiyu/
├─ welcome.html            欢迎页（/）
├─ login.html              登录页（/login）
├─ index.html              控制台内容（/dashboard）
├─ admin.html              临时账号后台（/admin）
├─ assets/
│  ├─ site.css             全站样式
│  ├─ ui.js                主题、时钟、身份、退出、旧链接修正
│  ├─ home.js              控制台小程序清单与筛选
│  ├─ app-shell.js         小程序运行壳
│  └─ workshop.js          AI 工坊提示词生成器
├─ apps/                   4 个示例小程序
├─ template/               新小程序模板
├─ db/
│  └─ schema.sql           site_users 建表 SQL
├─ tools/
│  ├─ serve.mjs            路由、登录、权限、管理 API、数据库
│  ├─ build.mjs            生成 apps/apps.json
│  ├─ new-app.mjs          创建小程序骨架
│  └─ lib/apps.mjs         扫描 apps
├─ render.yaml
├─ RENDER.md
├─ README.md
└─ package.json
```

---

## 安全说明

- 真实凭据只放在 Render 环境变量里，源码中没有密码。
- 临时账号密码使用 bcrypt（cost 10）哈希后写入 Neon。
- 会话 Cookie 使用 HMAC 签名，HttpOnly，SameSite=Lax。
- 管理 API 需要服务端 owner 角色，前端隐藏按钮不是权限控制。
- 所有 SQL 使用参数化查询。
- 数据库连接串、初始密码不要提交到 GitHub。
- 如果以纯静态方式发布，将失去所有登录和权限保护。

---

想改名字、配色，或再加一个小程序，直接说。
