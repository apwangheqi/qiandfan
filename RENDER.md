# 部署到 Render（Neon PostgreSQL 持久化版）

项目形态：**Render Web Service + Neon PostgreSQL**。

- 启动命令固定：`node tools/serve.mjs`
- 运行环境：Node 18+，Render 免费版 512MB
- 主账号：qi、fan，只从环境变量读取，固定管理员
- 临时账号：存 Neon `site_users` 表，bcrypt 哈希，Render 重启/休眠/重新部署都不丢
- 不要选 **Static Site**。纯静态托管不会运行 Node 后端，也没有真正的登录和权限。

---

## 0. 路由

| 路由 | 内容 | 权限 |
| --- | --- | --- |
| `/` | 欢迎页（qi&fan / 赠言 / 进入） | 公开 |
| `/login` | 账号登录页 | 公开；已登录跳 `/dashboard` |
| `/dashboard` | 控制台：AI 工坊 + 4 个小程序 | 登录后 |
| `/admin` | 临时账号后台 | 仅 qi、fan |
| `/healthz` | 健康检查 | 公开，无需登录 |

未登录访问 `/dashboard`、小程序、工坊或受保护静态资源，会跳 `/login`。

---

## 1. Neon PostgreSQL

1. 注册 [Neon](https://neon.tech/)，创建一个免费项目。
2. 复制连接串，形如：

```text
postgresql://user:password@ep-xxxx.ap-southeast-1.aws.neon.tech/neondb?sslmode=require
```

3. 这个连接串就是 Render 的 `DATABASE_URL`。不要提交到 GitHub。
4. 建表不需要手动执行：服务启动时会自动执行 `CREATE TABLE IF NOT EXISTS`，建表 SQL 也已放在 `db/schema.sql`。

表结构：

```sql
CREATE TABLE IF NOT EXISTS site_users (
  id SERIAL PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  is_admin BOOLEAN DEFAULT false,
  created_at TIMESTAMP DEFAULT now()
);
```

说明：

- 主账号 qi、fan **不写入数据库**，来自环境变量。
- 临时账号写入这张表，`is_admin` 固定为 `false`。
- 临时账号密码只存 bcrypt 哈希，不存明文。
- 会话每次请求都会确认临时账号仍在数据库里；删除账号后旧 Cookie 会失效。
- Neon 免费版计算实例可能自动休眠，但数据保存在数据库里，重新连接后仍然存在。

---

## 2. 部署到 Render

### 推荐：Blueprint

1. 把本项目内容推到 GitHub，`render.yaml` 放在仓库根目录。
2. Render Dashboard → **New +** → **Blueprint**。
3. 选择仓库，Render 读取 `render.yaml`。
4. Plan 选 **Free**，区域选 **Singapore**。
5. 按提示填写：

| 变量 | 填什么 |
| --- | --- |
| `ADMIN_QI_USER` | `qi` |
| `ADMIN_QI_PASS` | 你为 qi 设定的初始密码 |
| `ADMIN_FAN_USER` | `fan` |
| `ADMIN_FAN_PASS` | 你为 fan 设定的初始密码 |
| `DATABASE_URL` | Neon 的 PostgreSQL 连接串 |

6. 点 **Apply / Create Web Service**。
7. 等待构建完成，健康检查 `/healthz` 通过。
8. 打开：

```text
https://<你的服务名>.onrender.com
```

### 手动创建

| 配置 | 值 |
| --- | --- |
| Type | **Web Service** |
| Runtime | Node |
| Region | **Singapore** |
| Plan | Free |
| Build Command | `npm install` |
| Start Command | `node tools/serve.mjs` |
| Health Check Path | `/healthz` |

环境变量：

```text
ADMIN_QI_USER=qi
ADMIN_QI_PASS=你的 qi 密码
ADMIN_FAN_USER=fan
ADMIN_FAN_PASS=你的 fan 密码
DATABASE_URL=Neon 连接串
AUTH_SESSION_DAYS=7
HOST=0.0.0.0
NODE_ENV=production
```

**不要手动设置 `PORT`**，Render 会注入。服务监听 `0.0.0.0`。

如果缺少账号变量或 `DATABASE_URL`，服务会直接拒绝启动。
这是故意的：不会用空账号或没有数据库的状态上线。

---

## 3. 登录与会话

- 登录接口：`POST /login`
- 登录页：`GET /login`
- 成功后跳转：`/dashboard`
- 登录校验完全在 Node 后端完成，不是前端假登录。
- 初始账号 qi、fan 用 bcrypt 哈希保存在内存里（原始密码来自环境变量）。
- 临时账号用 bcrypt 哈希保存在 Neon。
- 登录 Cookie：

```text
HttpOnly; SameSite=Lax; Secure; Max-Age=604800
```

- 默认 7 天免登，可通过 `AUTH_SESSION_DAYS` 调整（1–30）。
- Cookie 内容有 HMAC 签名，包含用户名、角色、账号 id、过期时间。
- 初始账号的会话不依赖数据库；Render 重启后仍有效。
- 临时账号的会话带数据库 id；每次请求检查数据库账号仍存在，Render 重启后仍有效，删除账号后立即失效。
- 修改 `ADMIN_QI_PASS` / `ADMIN_FAN_PASS` 会改变签名密钥，所有人需要重新登录。

### 密码错误冷却

- 同一 IP 10 分钟内最多失败 8 次。
- 第 9 次进入冷却，登录页显示“试得太频繁了”。
- 冷却计数在内存里，Render 重启/休眠回收后清零。
- Render 上使用 `X-Forwarded-For` 中代理观察到的地址；如自行加代理，可设 `TRUST_PROXY=1`。

---

## 4. 管理员后台

只有 qi、fan 可以访问 `/admin`。临时账号访问会得到 403。

后台支持：

- 查看两个初始账号（不可删除）
- 新增临时账号
- 删除临时账号
- 查看临时账号创建时间

安全要求：

- 密码使用 bcrypt（cost 10）哈希后入库。
- 接口绝不返回密码或哈希。
- 使用参数化 SQL，不拼接用户名/密码。
- 用户名统一转小写，限制 2–24 位 `[a-z0-9_-]`。
- 密码限制 6–72 字节（bcrypt 输入上限）。
- 只有服务端判定为 `owner` 的账号才能调用管理 API。
- 没有注册页，也没有公开注册接口。

---

## 5. 持久化行为

| 场景 | qi / fan | 临时账号 | 登录状态 |
| --- | --- | --- | --- |
| Render 休眠后唤醒 | 仍在（环境变量） | 仍在（Neon） | 初始账号/临时账号都仍有效 |
| Render 重启 | 仍在 | 仍在 | 有效（Cookie 未过期） |
| 推送代码重新部署 | 仍在 | 仍在 | 有效（环境变量和数据库不变） |
| 删除临时账号 | — | 删除 | 该账号旧 Cookie 失效 |
| 修改 qi/fan 密码 | 新密码 | 仍在 | 所有人重新登录 |

**不需要持久磁盘，也不需要本地 SQLite。** 数据在 Neon。

---

## 6. 免费版资源

- Render Free Web Service：512MB 内存，约 15 分钟无请求休眠，冷启动约 1 分钟。
- Neon Free：数据库持久化，计算实例可能自动休眠；重新连接即可。
- 本项目 `pg` 连接池最大 5 条连接，bcrypt cost 10，内存占用远低于 512MB。
- 没有图片处理、没有本地文件写入，Render 临时文件系统不影响账号数据。

---

## 7. 上线检查

- [ ] `/` 显示欢迎页，按钮「进入」跳到 `/login`
- [ ] 未登录访问 `/dashboard` 自动跳 `/login`
- [ ] 未登录访问 `/apps/pomodoro/index.html` 自动跳 `/login`
- [ ] 未登录访问 `/apps/apps.json` 返回 401
- [ ] qi、fan 都能登录并进入 `/dashboard`
- [ ] 导航显示当前登录用户名
- [ ] 只有 qi、fan 能看到「后台」入口
- [ ] qi 或 fan 能在 `/admin` 新增临时账号
- [ ] 临时账号能登录 `/dashboard`，但访问 `/admin` 返回 403
- [ ] 删除临时账号后，该账号不能再登录
- [ ] 连续输错 8 次后第 9 次进入冷却
- [ ] 关闭浏览器再打开，7 天内仍免登
- [ ] Render 重启后临时账号仍然存在
- [ ] `/healthz` 未登录返回 200
- [ ] AI 工坊、4 个小程序、深色模式、手机布局正常

---

## 8. 更新与修改

### 更新代码

```bash
git add .
git commit -m "update"
git push
```

Render 自动部署。数据库 `site_users` 不会被清空。

### 修改初始密码

Render → Environment 修改 `ADMIN_QI_PASS` / `ADMIN_FAN_PASS`，保存并重新部署。
旧会话会全部失效，需要重新登录。

### 修改数据库

在 Neon SQL Editor 执行 `db/schema.sql` 可以重建表；`CREATE TABLE IF NOT EXISTS` 不会清空已有数据。
不要执行 `DROP TABLE`，否则临时账号会丢失。

---

## 9. 绑定域名（Spaceship）

域名：`0781907415.men`

**顺序很重要：先让 Render 服务 Live，再配 DNS。** 在服务创建之前，没有 `xxx.onrender.com` 目标可以解析。

### 1. 在 Render 添加域名

Render 服务 → **Settings** → **Custom Domains** → **Add Custom Domain**，添加两个：

```text
0781907415.men
www.0781907415.men
```

Render 会显示每个域名需要的 DNS 目标，通常是：

```text
<你的服务名>.onrender.com
```

以 Render 页面实际显示的值为准，不要照抄文档。

### 2. 在 Spaceship 配置 DNS

进入 Spaceship → 你的域名 → **Advanced DNS / DNS Records**。

先删除该域名原有的默认停放记录（常见的 `@` A 记录、`www` CNAME），避免冲突。

然后添加：

| Type | Host / Name | Value | TTL |
| --- | --- | --- | --- |
| `ALIAS` | `@` | `<你的服务名>.onrender.com` | 5 min / Auto |
| `CNAME` | `www` | `<你的服务名>.onrender.com` | 5 min / Auto |

Spaceship 支持在根域名使用 ALIAS（CNAME flattening）。
如果界面上 ALIAS 被归在 CNAME 推荐类型里，选择那个 ALIAS/CNAME flattening 选项即可。

> 如果 Spaceship 当前面板没有 ALIAS 选项，备选方案是根域名 A 记录指向 Render 的负载均衡 IP `216.24.57.1`。
> 但 A 记录会写死 IP，优先用 ALIAS。

### 3. 等待验证与证书

- 回 Render 看 Custom Domains 状态：`Pending` → `Verified`。
- 验证通过后 Render 自动签发 HTTPS 证书。
- DNS 传播通常几分钟，最长可能几十分钟。
- 完成后访问：

```text
https://0781907415.men
https://www.0781907415.men
```

### 4. 注意

- 换域名后 Cookie 不跨域名，需要在 `0781907415.men` 重新登录一次。
- 登录认证不依赖域名，但 Cookie 是绑定当前域名的。
- 建议在 Render 里把一个域名设为主域名，另一个做 301 跳转，避免两个地址各自登录。
- 域名解析只负责把访客带到 Render；登录、Neon、权限仍然由服务端处理。

---

## 10. 常见问题

**启动失败：缺少 DATABASE_URL**

在 Render Environment 添加 Neon 连接串，重新部署。
本项目不使用本地数据库，缺少连接串不会启动。

**启动失败：无法连接 DATABASE_URL 或创建表**

- 检查连接串是否完整，是否包含 `sslmode=require`
- 检查 Neon 项目是否被删除或暂停
- 检查连接串中的用户名/密码是否被 URL 编码
- 检查 Render 是否能访问公网（默认可以）

**登录后马上跳回登录页**

- 确认使用 `https://` 域名
- 检查浏览器是否禁用 Cookie
- 如果刚改过初始密码，旧 Cookie 会失效
- 如果前面又套了反向代理，可设置 `SITE_SECURE_COOKIE=1`

**临时账号重启后还在吗？**

在。数据在 Neon，不在 Render 文件系统或进程内存。
如果不在，先检查 `DATABASE_URL` 是否指向了另一个 Neon 项目，或是否手动清空过表。

**输错太多次被锁**

等 10 分钟，或在 Render 重启服务清空内存计数。

**后台提示数据库不可用**

检查 Neon 项目状态和连接串。初始账号仍可从环境变量登录，但临时账号登录和后台管理会受影响。

---

## 11. 环境变量清单

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `ADMIN_QI_USER` | 是 | qi 的用户名，建议 `qi` |
| `ADMIN_QI_PASS` | 是 | qi 的密码，6–72 字节 |
| `ADMIN_FAN_USER` | 是 | fan 的用户名，建议 `fan` |
| `ADMIN_FAN_PASS` | 是 | fan 的密码，6–72 字节 |
| `DATABASE_URL` | 是 | Neon PostgreSQL 连接串 |
| `AUTH_SESSION_DAYS` | 否 | 免登天数，默认 7 |
| `HOST` | 否 | Render 建议 `0.0.0.0` |
| `NODE_ENV` | 否 | 建议 `production` |
| `SITE_SECRET` | 否 | 额外签名密钥；设置后不要随意更换 |
| `TRUST_PROXY` | 否 | 反代环境设为 `1`；Render 自动开启 |
| `SITE_SECURE_COOKIE` | 否 | 强制 Cookie 只走 HTTPS |

---

## 12. 官方参考

- [Render Blueprint YAML](https://render.com/docs/blueprint-spec)
- [Render Free Plan](https://render.com/docs/free)
- [Render 环境变量](https://render.com/docs/configure-environment-variables)
- [Neon 文档](https://neon.tech/docs)
- [Neon 连接字符串](https://neon.tech/docs/connect/connect-from-any-app)
