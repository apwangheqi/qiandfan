import http from "node:http";
import crypto from "node:crypto";
import dns from "node:dns";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import bcrypt from "bcryptjs";
import { scanApps } from "./lib/apps.mjs";

// Some networks advertise Neon AAAA records but cannot complete the IPv6
// handshake. Prefer IPv4 for the database connection; this also works on Render.
dns.setDefaultResultOrder("ipv4first");

const { Pool } = pg;

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const rootPrefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;

// Render gives us PORT and puts an HTTPS reverse proxy in front of the app.
const IS_RENDER = process.env.RENDER === "true" || Boolean(process.env.RENDER_EXTERNAL_URL);
const startPort = Number(process.env.PORT) || 4310;
const host = process.env.HOST || (IS_RENDER ? "0.0.0.0" : "127.0.0.1");
const TRUST_PROXY =
  process.env.TRUST_PROXY === "1" || (IS_RENDER && process.env.TRUST_PROXY !== "0");
const EXTERNAL_URL = String(process.env.RENDER_EXTERNAL_URL || "").replace(/\/+$/, "");

const SESSION_COOKIE = "yiyu_session";
const SESSION_DAYS = Math.min(30, Math.max(1, Number(process.env.AUTH_SESSION_DAYS) || 7));
const SESSION_TTL_MS = SESSION_DAYS * 24 * 60 * 60 * 1000;
const BCRYPT_ROUNDS = 10;

const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX_FAILURES = 8;
const loginAttempts = new Map();

function fatal(message) {
  console.error("");
  console.error(`  [启动失败] ${message}`);
  console.error("");
  process.exit(1);
}

function normalizeUsername(value) {
  return String(value || "").trim().toLowerCase();
}

function validUsername(value) {
  return /^[a-z0-9][a-z0-9_-]{1,23}$/.test(value);
}

function validPassword(value) {
  if (typeof value !== "string") return false;
  const bytes = Buffer.byteLength(value, "utf8");
  return bytes >= 6 && bytes <= 72;
}

// ---------------------------------------------------------------------------
// Root accounts: env only, never stored in the database.
// ---------------------------------------------------------------------------

const ROOT_ENV = [
  {
    usernameEnvs: ["ADMIN_QI_USER", "QI_USERNAME"],
    passwordEnvs: ["ADMIN_QI_PASS", "QI_PASSWORD"],
  },
  {
    usernameEnvs: ["ADMIN_FAN_USER", "FAN_USERNAME"],
    passwordEnvs: ["ADMIN_FAN_PASS", "FAN_PASSWORD"],
  },
];

function firstEnv(names) {
  for (const name of names) {
    const value = process.env[name];
    if (value) return value;
  }
  return "";
}

const missingEnv = [];
const rootSeeds = [];

for (const entry of ROOT_ENV) {
  const username = normalizeUsername(firstEnv(entry.usernameEnvs));
  const password = firstEnv(entry.passwordEnvs);

  if (!username) missingEnv.push(entry.usernameEnvs[0]);
  if (!password) missingEnv.push(entry.passwordEnvs[0]);

  if (username && !validUsername(username)) {
    fatal(`${entry.usernameEnvs[0]} 需要 2–24 位小写字母、数字、下划线或连字符。`);
  }
  if (password && !validPassword(password)) {
    fatal(`${entry.passwordEnvs[0]} 需要 6–72 字节（bcrypt 的输入上限）。`);
  }

  rootSeeds.push({ username, password });
}

if (missingEnv.length > 0) {
  fatal(`缺少环境变量：${missingEnv.join("、")}。初始账号必须从环境变量读取。`);
}

if (new Set(rootSeeds.map((seed) => seed.username)).size !== rootSeeds.length) {
  fatal("ADMIN_QI_USER 和 ADMIN_FAN_USER 不能是同一个用户名。");
}

const DATABASE_URL = process.env.DATABASE_URL || "";
if (!DATABASE_URL) {
  fatal("缺少 DATABASE_URL。临时账号需要 Neon PostgreSQL 持久保存。");
}

const SESSION_SECRET = crypto
  .createHash("sha256")
  .update(
    `yiyu-session-v3:${process.env.SITE_SECRET || ""}:${rootSeeds
      .map((seed) => `${seed.username}:${seed.password}`)
      .join("|")}`
  )
  .digest("hex");

const rootAccounts = new Map();

for (const seed of rootSeeds) {
  const passwordHash = bcrypt.hashSync(seed.password, BCRYPT_ROUNDS);
  rootAccounts.set(seed.username, {
    username: seed.username,
    role: "owner",
    kind: "root",
    id: `root:${seed.username}`,
    passwordHash,
  });
  seed.password = "";
}

const DUMMY_BCRYPT_HASH = bcrypt.hashSync(crypto.randomBytes(18).toString("hex"), BCRYPT_ROUNDS);

// ---------------------------------------------------------------------------
// Neon PostgreSQL
// ---------------------------------------------------------------------------

const needsSsl = !/localhost|127\.0\.0\.1/i.test(DATABASE_URL);
const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: needsSsl ? { rejectUnauthorized: false } : false,
  max: 5,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 30_000,
});

pool.on("error", (error) => {
  console.error("  [PostgreSQL] 连接池错误：", error.message);
});

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS site_users (
  id SERIAL PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  is_admin BOOLEAN DEFAULT false,
  created_at TIMESTAMP DEFAULT now()
);

CREATE TABLE IF NOT EXISTS coldwar_sessions (
  id SERIAL PRIMARY KEY,
  started_by TEXT NOT NULL,
  reason TEXT,
  started_at TIMESTAMPTZ DEFAULT now(),
  ended_by TEXT,
  ended_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS coldwar_letters (
  id SERIAL PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES coldwar_sessions(id) ON DELETE CASCADE,
  sender TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS coldwar_letters_session_idx ON coldwar_letters (session_id, id);
`;

async function ensureSchema() {
  await pool.query(SCHEMA_SQL);
}

async function findTempUser(username) {
  const result = await pool.query(
    `SELECT id, username, password_hash, created_at
       FROM site_users
      WHERE username = $1 AND is_admin = false
      LIMIT 1`,
    [username]
  );
  return result.rows[0] || null;
}

async function findTempUserById(id) {
  const result = await pool.query(
    `SELECT id, username, created_at
       FROM site_users
      WHERE id = $1 AND is_admin = false
      LIMIT 1`,
    [id]
  );
  return result.rows[0] || null;
}

async function listTempUsers() {
  const result = await pool.query(
    `SELECT id, username, created_at
       FROM site_users
      WHERE is_admin = false
      ORDER BY created_at DESC, id DESC`
  );

  return result.rows.map((row) => ({
    username: row.username,
    role: "temp",
    kind: "temp",
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
  }));
}

async function listAdminUsers() {
  return {
    roots: [...rootAccounts.values()].map((account) => ({
      username: account.username,
      role: "owner",
      kind: "root",
      createdAt: null,
    })),
    temporary: await listTempUsers(),
  };
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".woff2": "font/woff2",
};

function send(res, status, type, body, method = "GET") {
  const buffer = Buffer.from(body, "utf8");
  res.writeHead(status, {
    "Content-Type": type,
    "Content-Length": buffer.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  if (method === "HEAD") res.end();
  else res.end(buffer);
}

function sendJson(res, status, value, method = "GET") {
  send(res, status, "application/json; charset=utf-8", `${JSON.stringify(value)}\n`, method);
}

function redirect(res, location, status = 302, cookie = null) {
  const headers = {
    Location: location,
    "Cache-Control": "no-store",
    "Content-Length": "0",
  };
  if (cookie) headers["Set-Cookie"] = cookie;
  res.writeHead(status, headers);
  res.end();
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => {
    const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
    return entities[character];
  });
}

function notFound(res, method, pathname) {
  const safePath = escapeHtml(pathname);
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>404 · 一隅</title>
<style>
  body { margin:0; min-height:100vh; display:grid; place-items:center; background:#f7f3eb; color:#23211d; font-family:"PingFang SC","Microsoft YaHei",sans-serif; }
  main { max-width:520px; padding:40px 26px; text-align:center; }
  .code { color:#e85b37; font:600 13px ui-monospace,monospace; letter-spacing:.18em; }
  h1 { margin:14px 0 10px; font:700 42px "Songti SC","SimSun",serif; letter-spacing:-.03em; }
  p { margin:0; color:#746c60; font-size:13px; line-height:1.8; }
  code { padding:2px 6px; border:1px solid rgba(35,33,29,.14); border-radius:6px; background:#efe8dc; font-size:12px; }
  a { display:inline-flex; margin-top:24px; padding:11px 18px; border-radius:999px; background:#23211d; color:#f7f3eb; font-size:13px; text-decoration:none; }
</style>
</head>
<body>
<main>
  <span class="code">404 / NOT FOUND</span>
  <h1>这里是一面空墙</h1>
  <p>没有找到 <code>${safePath}</code>。<br>可能它被改名了，或者还没被放进抽屉。</p>
  <a href="/dashboard">回到控制台</a>
</main>
</body>
</html>`;
  send(res, 404, "text/html; charset=utf-8", html, method);
}

function forbidden(res, method = "GET") {
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>没有权限 · 一隅</title>
<style>
  body { margin:0; min-height:100vh; display:grid; place-items:center; background:#f7f3eb; color:#23211d; font-family:"PingFang SC","Microsoft YaHei",sans-serif; }
  main { max-width:520px; padding:40px 26px; text-align:center; }
  .code { color:#e85b37; font:600 13px ui-monospace,monospace; letter-spacing:.18em; }
  h1 { margin:14px 0 10px; font:700 42px "Songti SC","SimSun",serif; letter-spacing:-.03em; }
  p { margin:0; color:#746c60; font-size:13px; line-height:1.8; }
  a { display:inline-flex; margin-top:24px; padding:11px 18px; border-radius:999px; background:#23211d; color:#f7f3eb; font-size:13px; text-decoration:none; }
</style>
</head>
<body>
<main>
  <span class="code">403 / INVITE ONLY</span>
  <h1>这扇门只给 qi 和 fan</h1>
  <p>临时账号可以进控制台，但不能进入管理后台。</p>
  <a href="/dashboard">回到控制台</a>
</main>
</body>
</html>`;
  send(res, 403, "text/html; charset=utf-8", html, method);
}

function readBody(req, limit = 16 * 1024) {
  return new Promise((resolve, reject) => {
    let body = "";
    let size = 0;

    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      size += Buffer.byteLength(chunk);
      if (size > limit) {
        const error = new Error("Request body too large");
        error.status = 413;
        reject(error);
        req.destroy();
        return;
      }
      body += chunk;
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

async function readJson(req) {
  const type = String(req.headers["content-type"] || "");
  if (!type.includes("application/json")) {
    const error = new Error("Content-Type 必须是 application/json");
    error.status = 415;
    throw error;
  }

  const body = await readBody(req);
  let value;

  try {
    value = JSON.parse(body);
  } catch (error) {
    const parseError = new Error("JSON 格式不正确");
    parseError.status = 400;
    throw parseError;
  }

  if (!value || typeof value !== "object" || Array.isArray(value)) {
    const shapeError = new Error("请求内容不正确");
    shapeError.status = 400;
    throw shapeError;
  }

  return value;
}

function parseCookies(header) {
  const cookies = {};
  if (!header) return cookies;

  String(header)
    .split(";")
    .forEach((part) => {
      const equals = part.indexOf("=");
      if (equals < 0) return;
      const key = part.slice(0, equals).trim();
      const value = part.slice(equals + 1).trim();
      try {
        cookies[key] = decodeURIComponent(value);
      } catch (error) {
        cookies[key] = value;
      }
    });

  return cookies;
}

function clientAddress(req) {
  if (!TRUST_PROXY) return req.socket.remoteAddress || "unknown";

  // Render appends the proxy-observed address. Right-most entry prevents a
  // client from spoofing X-Forwarded-For to bypass the login cooldown.
  const chain = String(req.headers["x-forwarded-for"] || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);

  return chain.length > 0 ? chain[chain.length - 1] : req.socket.remoteAddress || "unknown";
}

function isRateLimited(key) {
  const entry = loginAttempts.get(key);
  if (!entry) return false;
  if (entry.resetAt < Date.now()) {
    loginAttempts.delete(key);
    return false;
  }
  return entry.count >= RATE_MAX_FAILURES;
}

function recordFailure(key) {
  const now = Date.now();
  const entry = loginAttempts.get(key);

  if (!entry || entry.resetAt < now) {
    loginAttempts.set(key, { count: 1, resetAt: now + RATE_WINDOW_MS });
    return;
  }

  entry.count += 1;
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

function signSession(data) {
  return crypto.createHmac("sha256", SESSION_SECRET).update(data).digest("base64url");
}

function createSessionToken(account) {
  const payload = {
    u: account.username,
    r: account.role,
    i: account.id,
    exp: Date.now() + SESSION_TTL_MS,
  };
  const data = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${data}.${signSession(data)}`;
}

async function readSession(req) {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (!token) return null;

  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;

  const data = token.slice(0, dot);
  const supplied = Buffer.from(token.slice(dot + 1));
  const expected = Buffer.from(signSession(data));

  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
    return null;
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(data, "base64url").toString("utf8"));
  } catch (error) {
    return null;
  }

  if (
    !payload ||
    typeof payload.u !== "string" ||
    typeof payload.i !== "string" ||
    !Number.isFinite(payload.exp) ||
    payload.exp < Date.now()
  ) {
    return null;
  }

  if (payload.r === "owner") {
    const rootAccount = rootAccounts.get(normalizeUsername(payload.u));
    if (!rootAccount || rootAccount.id !== payload.i) return null;
    return rootAccount;
  }

  if (payload.r === "temp") {
    const match = /^temp:(\d+)$/.exec(payload.i);
    if (!match) return null;

    const id = Number(match[1]);
    if (!Number.isSafeInteger(id)) return null;

    const row = await findTempUserById(id);
    if (!row || row.username !== normalizeUsername(payload.u)) return null;

    return {
      username: row.username,
      role: "temp",
      kind: "temp",
      id: `temp:${row.id}`,
    };
  }

  return null;
}

function sessionCookie(req, token, maxAgeSeconds) {
  const forwarded = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
  const secure = process.env.SITE_SECURE_COOKIE === "1" || IS_RENDER || forwarded === "https";
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${
    secure ? "; Secure" : ""
  }`;
}

function clearSessionCookie(req) {
  return sessionCookie(req, "", 0);
}

// ---------------------------------------------------------------------------
// Authentication
// ---------------------------------------------------------------------------

async function authenticate(username, password) {
  const key = normalizeUsername(username);
  const rootAccount = rootAccounts.get(key);

  if (rootAccount) {
    const ok = bcrypt.compareSync(String(password ?? ""), rootAccount.passwordHash);
    return ok ? rootAccount : null;
  }

  const temp = await findTempUser(key);
  const hash = temp ? temp.password_hash : DUMMY_BCRYPT_HASH;
  const ok = bcrypt.compareSync(String(password ?? ""), hash);

  if (!ok || !temp) return null;

  return {
    username: temp.username,
    role: "temp",
    kind: "temp",
    id: `temp:${temp.id}`,
  };
}

async function handleLogin(req, res, account) {
  if (account) {
    redirect(res, "/dashboard", 303);
    return;
  }

  const ip = clientAddress(req);
  if (isRateLimited(ip)) {
    redirect(res, "/login?error=slow", 303);
    return;
  }

  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    redirect(res, "/login?error=1", 303);
    return;
  }

  const form = new URLSearchParams(body);
  const username = normalizeUsername(form.get("username"));
  const password = form.get("password") || "";

  if (!validUsername(username) || !validPassword(password)) {
    recordFailure(ip);
    redirect(res, "/login?error=1", 303);
    return;
  }

  let authenticated;
  try {
    authenticated = await authenticate(username, password);
  } catch (error) {
    console.error("  [PostgreSQL] 登录查询失败：", error.message);
    redirect(res, "/login?error=db", 303);
    return;
  }

  if (!authenticated) {
    recordFailure(ip);
    redirect(res, "/login?error=1", 303);
    return;
  }

  loginAttempts.delete(ip);
  const token = createSessionToken(authenticated);
  redirect(res, "/dashboard", 303, sessionCookie(req, token, Math.floor(SESSION_TTL_MS / 1000)));
}

// ---------------------------------------------------------------------------
// Admin API
// ---------------------------------------------------------------------------

async function handleAdminUsers(req, res, account) {
  if (!account) {
    sendJson(res, 401, { ok: false, error: "请先登录。" }, req.method);
    return;
  }
  if (account.role !== "owner") {
    sendJson(res, 403, { ok: false, error: "只有 qi 和 fan 可以管理账号。" }, req.method);
    return;
  }

  if (req.method === "GET" || req.method === "HEAD") {
    try {
      sendJson(res, 200, { ok: true, users: await listAdminUsers() }, req.method);
    } catch (error) {
      console.error("  [PostgreSQL] 读取账号失败：", error.message);
      sendJson(res, 500, { ok: false, error: "数据库暂时不可用。" }, req.method);
    }
    return;
  }

  if (req.method === "POST") {
    let body;
    try {
      body = await readJson(req);
    } catch (error) {
      sendJson(res, error.status || 400, { ok: false, error: error.message }, req.method);
      return;
    }

    const username = normalizeUsername(body.username);
    const password = body.password || "";

    if (!validUsername(username)) {
      sendJson(res, 400, { ok: false, error: "用户名需要 2–24 位小写字母、数字、下划线或连字符。" }, req.method);
      return;
    }
    if (!validPassword(password)) {
      sendJson(res, 400, { ok: false, error: "密码需要 6–72 字节（bcrypt 的输入上限）。" }, req.method);
      return;
    }
    if (rootAccounts.has(username)) {
      sendJson(res, 409, { ok: false, error: "这个用户名是初始账号，不能创建临时账号。" }, req.method);
      return;
    }

    try {
      const passwordHash = bcrypt.hashSync(password, BCRYPT_ROUNDS);
      await pool.query(
        `INSERT INTO site_users (username, password_hash, is_admin)
         VALUES ($1, $2, false)`,
        [username, passwordHash]
      );
      sendJson(res, 201, { ok: true, users: await listAdminUsers() }, req.method);
    } catch (error) {
      if (error.code === "23505") {
        sendJson(res, 409, { ok: false, error: "这个用户名已经存在。" }, req.method);
        return;
      }
      console.error("  [PostgreSQL] 创建账号失败：", error.message);
      sendJson(res, 500, { ok: false, error: "数据库暂时不可用。" }, req.method);
    }
    return;
  }

  if (req.method === "DELETE") {
    let body;
    try {
      body = await readJson(req);
    } catch (error) {
      sendJson(res, error.status || 400, { ok: false, error: error.message }, req.method);
      return;
    }

    const username = normalizeUsername(body.username);

    if (rootAccounts.has(username)) {
      sendJson(res, 400, { ok: false, error: "初始账号不能删除。" }, req.method);
      return;
    }

    try {
      const result = await pool.query(
        `DELETE FROM site_users
          WHERE username = $1 AND is_admin = false
          RETURNING id`,
        [username]
      );

      if (result.rowCount === 0) {
        sendJson(res, 404, { ok: false, error: "没有这个临时账号。" }, req.method);
        return;
      }

      sendJson(res, 200, { ok: true, users: await listAdminUsers() }, req.method);
    } catch (error) {
      console.error("  [PostgreSQL] 删除账号失败：", error.message);
      sendJson(res, 500, { ok: false, error: "数据库暂时不可用。" }, req.method);
    }
    return;
  }

  res.writeHead(405, { Allow: "GET, POST, DELETE", "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ ok: false, error: "Method not allowed" }));
}

// ---------------------------------------------------------------------------
// Static files
// ---------------------------------------------------------------------------

async function serveAppsJson(res, method) {
  const apps = await scanApps(root);
  send(res, 200, "application/json; charset=utf-8", `${JSON.stringify(apps, null, 2)}\n`, method);
}

async function serveFile(req, res, pathname) {
  const method = req.method || "GET";
  let decoded;

  try {
    decoded = decodeURIComponent(pathname);
  } catch (error) {
    send(res, 400, "text/plain; charset=utf-8", "Bad request", method);
    return;
  }

  if (decoded.includes("\0")) {
    send(res, 400, "text/plain; charset=utf-8", "Bad request", method);
    return;
  }

  let relative = decoded.replace(/^[/\\]+/, "");
  if (relative === "") relative = "index.html";
  if (relative.endsWith("/")) relative += "index.html";

  let filePath = path.resolve(root, relative);
  if (filePath !== root && !filePath.startsWith(rootPrefix)) {
    send(res, 403, "text/plain; charset=utf-8", "Forbidden", method);
    return;
  }

  let info;
  try {
    info = await stat(filePath);
  } catch (error) {
    notFound(res, method, pathname);
    return;
  }

  if (info.isDirectory()) {
    filePath = path.join(filePath, "index.html");
    try {
      info = await stat(filePath);
    } catch (error) {
      notFound(res, method, pathname);
      return;
    }
  }

  if (!info.isFile()) {
    notFound(res, method, pathname);
    return;
  }

  const type = MIME[path.extname(filePath).toLowerCase()] || "application/octet-stream";
  const isLoginPage = path.basename(filePath) === "login.html";
  const headers = {
    "Content-Type": type,
    "Content-Length": info.size,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  };

  if (isLoginPage) {
    headers["X-Frame-Options"] = "DENY";
    headers["Referrer-Policy"] = "no-referrer";
  }

  res.writeHead(200, headers);

  if (method === "HEAD") {
    res.end();
    return;
  }

  const stream = createReadStream(filePath);
  stream.on("error", () => {
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
    }
    res.end("Could not read this file.");
  });
  stream.pipe(res);
}

// ---------------------------------------------------------------------------
// 冷战ing · 信封
// ---------------------------------------------------------------------------

const COLDWAR_TEXT_MAX = 500;
const COLDWAR_REASON_MAX = 60;

async function coldwarSnapshot(me) {
  const active = await pool.query(
    `SELECT id, started_by, started_at
       FROM coldwar_sessions
      WHERE ended_at IS NULL
      ORDER BY id DESC
      LIMIT 1`
  );
  const current = active.rows[0] || null;

  if (current) {
    const counted = await pool.query(
      `SELECT sender, count(*)::int AS total
         FROM coldwar_letters
        WHERE session_id = $1
        GROUP BY sender`,
      [current.id]
    );

    let mine = 0;
    let partner = 0;
    for (const row of counted.rows) {
      if (row.sender === me) mine += row.total;
      else partner += row.total;
    }

    return {
      ok: true,
      active: true,
      me,
      session: {
        id: current.id,
        startedBy: current.started_by,
        startedAt: current.started_at,
      },
      counts: { mine, partner, total: mine + partner },
      letters: [],
    };
  }

  const last = await pool.query(
    `SELECT id, started_by, started_at, ended_by, ended_at
       FROM coldwar_sessions
      ORDER BY id DESC
      LIMIT 1`
  );
  const session = last.rows[0] || null;
  let letters = [];

  if (session) {
    const rows = await pool.query(
      `SELECT id, sender, body, created_at
         FROM coldwar_letters
        WHERE session_id = $1
        ORDER BY id ASC
        LIMIT 200`,
      [session.id]
    );
    letters = rows.rows.map((row) => ({
      id: row.id,
      sender: row.sender,
      body: row.body,
      createdAt: row.created_at,
    }));
  }

  return {
    ok: true,
    active: false,
    me,
    session: session
      ? {
          id: session.id,
          startedBy: session.started_by,
          startedAt: session.started_at,
          endedBy: session.ended_by,
          endedAt: session.ended_at,
        }
      : null,
    letters,
  };
}

async function findActiveSession() {
  const result = await pool.query(
    `SELECT id FROM coldwar_sessions WHERE ended_at IS NULL ORDER BY id DESC LIMIT 1`
  );
  return result.rows[0] || null;
}

async function handleColdwar(req, res, account) {
  if (!account) {
    sendJson(res, 401, { ok: false, error: "请先登录。" }, req.method);
    return;
  }

  const me = account.username;

  if (req.method === "GET" || req.method === "HEAD") {
    try {
      sendJson(res, 200, await coldwarSnapshot(me), req.method);
    } catch (error) {
      console.error("  [PostgreSQL] 读取冷战状态失败：", error.message);
      sendJson(res, 500, { ok: false, error: "数据库暂时读不到。" }, req.method);
    }
    return;
  }

  if (req.method !== "POST") {
    res.writeHead(405, { Allow: "GET, POST, HEAD", "Content-Type": "text/plain; charset=utf-8" });
    res.end("Method not allowed");
    return;
  }

  let body;
  try {
    body = await readJson(req);
  } catch (error) {
    sendJson(res, error.status || 400, { ok: false, error: error.message }, req.method);
    return;
  }

  const action = String(body.action || "").trim();

  try {
    if (action === "start") {
      if (await findActiveSession()) {
        sendJson(res, 409, { ok: false, error: "已经在冷战里了。" }, req.method);
        return;
      }
      const reason = String(body.reason || "").trim().slice(0, COLDWAR_REASON_MAX);
      await pool.query(
        `INSERT INTO coldwar_sessions (started_by, reason) VALUES ($1, $2)`,
        [me, reason || null]
      );
      sendJson(res, 200, await coldwarSnapshot(me), req.method);
      return;
    }

    if (action === "send") {
      const session = await findActiveSession();
      if (!session) {
        sendJson(res, 409, { ok: false, error: "现在没有在冷战，先开始一次。" }, req.method);
        return;
      }

      const text = String(body.text || "").trim();
      if (!text) {
        sendJson(res, 400, { ok: false, error: "信封还是空的。" }, req.method);
        return;
      }
      if (text.length > COLDWAR_TEXT_MAX) {
        sendJson(res, 400, { ok: false, error: `一封信最多 ${COLDWAR_TEXT_MAX} 个字。` }, req.method);
        return;
      }

      await pool.query(
        `INSERT INTO coldwar_letters (session_id, sender, body) VALUES ($1, $2, $3)`,
        [session.id, me, text]
      );
      sendJson(res, 200, await coldwarSnapshot(me), req.method);
      return;
    }

    if (action === "end") {
      const session = await findActiveSession();
      if (!session) {
        sendJson(res, 409, { ok: false, error: "现在没有在冷战。" }, req.method);
        return;
      }

      await pool.query(
        `UPDATE coldwar_sessions SET ended_by = $1, ended_at = now() WHERE id = $2`,
        [me, session.id]
      );
      sendJson(res, 200, await coldwarSnapshot(me), req.method);
      return;
    }

    sendJson(res, 400, { ok: false, error: "不认识这个动作。" }, req.method);
  } catch (error) {
    console.error("  [PostgreSQL] 冷战写入失败：", error.message);
    sendJson(res, 500, { ok: false, error: "数据库暂时写不进去。" }, req.method);
  }
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

async function handleRequest(req, res) {
  try {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = url.pathname;
    const method = req.method || "GET";
    const account = await readSession(req);

    if (pathname === "/login" && method === "POST") {
      await handleLogin(req, res, account);
      return;
    }

    if (pathname === "/api/admin/users") {
      await handleAdminUsers(req, res, account);
      return;
    }

    if (pathname === "/api/coldwar") {
      await handleColdwar(req, res, account);
      return;
    }

    if (method !== "GET" && method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD", "Content-Type": "text/plain; charset=utf-8" });
      res.end("Method not allowed");
      return;
    }

    if (pathname === "/healthz") {
      sendJson(res, 200, { ok: true, service: "yiyu-studio" }, method);
      return;
    }

    if (pathname === "/api/session") {
      sendJson(
        res,
        200,
        account
          ? { authenticated: true, user: { username: account.username, role: account.role } }
          : { authenticated: false, user: null },
        method
      );
      return;
    }

    if (pathname === "/logout") {
      redirect(res, "/login", 302, clearSessionCookie(req));
      return;
    }

    if (pathname === "/" || pathname === "/welcome.html") {
      if (pathname === "/welcome.html") redirect(res, "/");
      else await serveFile(req, res, "/welcome.html");
      return;
    }

    if (pathname === "/dashboard/" || pathname === "/login/" || pathname === "/admin/") {
      redirect(res, pathname.slice(0, -1));
      return;
    }

    if (pathname === "/login") {
      if (account) redirect(res, "/dashboard");
      else await serveFile(req, res, "/login.html");
      return;
    }

    if (pathname === "/login.html") {
      redirect(res, account ? "/dashboard" : "/login");
      return;
    }

    // Public assets required by the welcome and login pages only.
    if (pathname === "/assets/site.css" || pathname === "/assets/favicon.svg") {
      await serveFile(req, res, pathname);
      return;
    }

    if (pathname === "/favicon.ico") {
      redirect(res, "/assets/favicon.svg", 301);
      return;
    }

    if (!account) {
      if (pathname.startsWith("/api/")) {
        sendJson(res, 401, { ok: false, error: "请先登录。" }, method);
      } else {
        redirect(res, "/login");
      }
      return;
    }

    if (pathname === "/dashboard" || pathname === "/dashboard.html") {
      if (pathname === "/dashboard.html") redirect(res, "/dashboard");
      else await serveFile(req, res, "/index.html");
      return;
    }

    if (pathname === "/index.html") {
      redirect(res, "/dashboard");
      return;
    }

    if (pathname === "/admin" || pathname === "/admin.html") {
      if (account.role !== "owner") {
        forbidden(res, method);
        return;
      }
      if (pathname === "/admin.html") redirect(res, "/admin");
      else await serveFile(req, res, "/admin.html");
      return;
    }

    if (pathname === "/apps/apps.json") {
      await serveAppsJson(res, method);
      return;
    }

    await serveFile(req, res, pathname);
  } catch (error) {
    console.error("Request failed:", error);
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
    }
    res.end("Internal server error");
  }
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

function publicUrl(port) {
  if (EXTERNAL_URL) return EXTERNAL_URL;
  const displayHost = host === "0.0.0.0" ? "127.0.0.1" : host;
  return `http://${displayHost}:${port}`;
}

function listen(port, attempt = 0) {
  const server = http.createServer(handleRequest);

  server.once("error", (error) => {
    if (error.code === "EADDRINUSE" && attempt < 20) {
      console.log(`  端口 ${port} 被占用了，试试 ${port + 1}…`);
      listen(port + 1, attempt + 1);
      return;
    }
    console.error("  启动失败：", error.message);
    process.exitCode = 1;
  });

  server.listen(port, host, () => {
    const base = publicUrl(port);
    console.log("");
    console.log("  ┌──────────────────────────────────────────┐");
    console.log("  │  一隅 · YIYU STUDIO                      │");
    console.log("  └──────────────────────────────────────────┘");
    console.log(`  网站     ${base}`);
    console.log(`  环境     ${IS_RENDER ? "Render Web Service" : "本地"}`);
    console.log(`  监听     ${host}:${port}`);
    console.log("  初始账号 2 个（环境变量 / bcrypt）");
    console.log("  临时账号 Neon PostgreSQL / bcrypt");
    console.log(`  登录     ${base}/login`);
    console.log(`  控制台   ${base}/dashboard`);
    console.log(`  后台     ${base}/admin`);
    console.log(`  健康检查 ${base}/healthz`);
    console.log("");
    console.log(
      IS_RENDER
        ? "  Render 服务运行中；修改环境变量后需要重新部署。"
        : "  改完文件刷新页面即可；Ctrl+C 停止。"
    );
    console.log("");
  });
}

async function shutdown(signal) {
  console.log(`\n  收到 ${signal}，正在停止…`);
  try {
    await pool.end();
  } catch (error) {
    console.error("  关闭数据库连接池时出错：", error.message);
  }
  process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

try {
  await ensureSchema();
  console.log("  [PostgreSQL] site_users 表已就绪。");
} catch (error) {
  console.error("");
  console.error("  [启动失败] 无法连接 DATABASE_URL 或创建 site_users 表。");
  console.error(`  ${error.message}`);
  console.error("  请检查 Neon 连接串、SSL 设置和数据库状态。");
  console.error("");
  process.exit(1);
}

if (IS_RENDER && (host === "127.0.0.1" || host === "localhost")) {
  console.warn("  [警告] Render 环境请监听 0.0.0.0，否则健康检查无法通过。");
}

listen(startPort);
