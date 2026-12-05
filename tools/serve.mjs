import http from "node:http";
import crypto from "node:crypto";
import dns from "node:dns";
import zlib from "node:zlib";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { createReadStream } from "node:fs";
import { readdir, readFile, stat, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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
// 固定对外域名；Render 的 RENDER_EXTERNAL_URL 默认指向 onrender 内部域名，
// 自定义域名必须在这里显式列出。PUBLIC_HOSTS 可按逗号追加额外白名单。
const KNOWN_PUBLIC_HOSTS = ["www.0781907415.men", "0781907415.men"];

const SESSION_COOKIE = "yiyu_session";
const CSRF_COOKIE = "yiyu_csrf";
const SESSION_DAYS = Math.min(30, Math.max(1, Number(process.env.AUTH_SESSION_DAYS) || 7));
const SESSION_TTL_MS = SESSION_DAYS * 24 * 60 * 60 * 1000;
const BCRYPT_ROUNDS = 10;

const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX_FAILURES = 8;      // 同一 IP
const RATE_ACCOUNT_FAILURES = 30; // 同一账号（放宽，防止被恶意锁死）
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

// 三档临时账号：admin 可进后台操作 / friend 可看全部小程序 / visitor 走访客规则
const ACCOUNT_TIERS = ["admin", "friend", "visitor"];
const TIER_LABELS = { admin: "管理员", friend: "朋友", visitor: "访客" };

function isRoot(account) {
  return Boolean(account && account.role === "owner" && account.kind === "root");
}

function accountTier(account) {
  if (isRoot(account)) return "admin";
  const tier = account && account.tier;
  return ACCOUNT_TIERS.includes(tier) ? tier : "visitor";
}

// 后台操作权：qi / fan，以及被授予「管理员」档的临时账号
function isAdmin(account) {
  return Boolean(account) && accountTier(account) === "admin";
}

function isFriend(account) {
  return accountTier(account) === "friend";
}

function requireAdmin(req, res, account) {
  if (!account) {
    sendJson(res, 401, { ok: false, error: "请先登录。" }, req.method);
    return false;
  }
  if (!isAdmin(account)) {
    sendJson(res, 403, { ok: false, error: "这扇门只给 qi 和 fan。" }, req.method);
    return false;
  }
  return true;
}

// 管家与工坊永远只给 qi / fan，临时账号即使是管理员档也进不来
function requireRoot(req, res, account) {
  if (!account) {
    sendJson(res, 401, { ok: false, error: "请先登录。" }, req.method);
    return false;
  }
  if (!isRoot(account)) {
    sendJson(res, 403, { ok: false, error: "这扇门只给 qi 和 fan。" }, req.method);
    return false;
  }
  return true;
}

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
  tier TEXT NOT NULL DEFAULT 'visitor',
  created_at TIMESTAMP DEFAULT now()
);

ALTER TABLE site_users ADD COLUMN IF NOT EXISTS tier TEXT NOT NULL DEFAULT 'visitor';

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

CREATE TABLE IF NOT EXISTS warm_vows (
  id SERIAL PRIMARY KEY,
  body TEXT NOT NULL,
  created_by TEXT NOT NULL,
  confirmed_by TEXT,
  confirmed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS warm_fragments (
  id SERIAL PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'text',
  title TEXT,
  body TEXT,
  happened_at DATE,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS warm_letters (
  id SERIAL PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'daily',
  sender TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS warm_state (
  id BOOLEAN PRIMARY KEY DEFAULT true,
  farewell_at TIMESTAMPTZ,
  frozen_at TIMESTAMPTZ,
  frozen_by TEXT
);

CREATE TABLE IF NOT EXISTS admin_uploads (
  id SERIAL PRIMARY KEY,
  app_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  file_count INTEGER NOT NULL,
  manifest JSONB,
  note TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS site_settings (
  id BOOLEAN PRIMARY KEY DEFAULT true,
  visitor_level TEXT NOT NULL DEFAULT 'tools',
  updated_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS auth_throttle (
  bucket TEXT PRIMARY KEY,
  fails INTEGER NOT NULL DEFAULT 0,
  reset_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS auth_sessions (
  sid TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  role TEXT NOT NULL,
  account_id TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS auth_sessions_expires_idx ON auth_sessions (expires_at);

CREATE TABLE IF NOT EXISTS site_edits (
  id SERIAL PRIMARY KEY,
  channel TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  slot TEXT,
  target TEXT,
  content TEXT,
  old_content TEXT,
  extra JSONB,
  reason TEXT,
  source TEXT NOT NULL DEFAULT 'manual',
  actor TEXT NOT NULL,
  decided_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS site_edits_slot_idx ON site_edits (slot, status, id);
CREATE INDEX IF NOT EXISTS site_edits_status_idx ON site_edits (status, id);
`;

async function ensureSchema() {
  await pool.query(SCHEMA_SQL);
}

// ---------------------------------------------------------------------------
// 访客权限：closed 什么也不给 / tools 可用公开小程序 / all 可看全部内容
// ---------------------------------------------------------------------------

const VISITOR_LEVELS = ["closed", "tools", "all"];
let visitorLevel = "tools";

async function loadVisitorLevel() {
  try {
    const result = await pool.query(`SELECT visitor_level FROM site_settings WHERE id = true LIMIT 1`);
    const saved = result.rows[0] && result.rows[0].visitor_level;
    visitorLevel = VISITOR_LEVELS.includes(saved) ? saved : "tools";
  } catch (error) {
    console.error("  [访客权限] 读取失败，暂按 tools 处理：", error.message);
    visitorLevel = "tools";
  }
  return visitorLevel;
}

async function saveVisitorLevel(level) {
  if (!VISITOR_LEVELS.includes(level)) {
    const error = new Error("访客权限只能是 closed、tools 或 all。");
    error.status = 400;
    throw error;
  }
  await pool.query(
    `INSERT INTO site_settings (id, visitor_level, updated_at)
     VALUES (true, $1, now())
     ON CONFLICT (id) DO UPDATE SET visitor_level = EXCLUDED.visitor_level, updated_at = now()`,
    [level]
  );
  visitorLevel = level;
  return visitorLevel;
}

function visitorCanUseApps(account) {
  if (isAdmin(account) || isFriend(account)) return true;
  return visitorLevel === "tools" || visitorLevel === "all";
}

function visitorCanSeeAll(account) {
  if (isAdmin(account) || isFriend(account)) return true;
  return visitorLevel === "all";
}

async function findTempUser(username) {
  const result = await pool.query(
    `SELECT id, username, password_hash, tier, created_at
       FROM site_users
      WHERE username = $1 AND is_admin = false
      LIMIT 1`,
    [username]
  );
  return result.rows[0] || null;
}

async function findTempUserById(id) {
  const result = await pool.query(
    `SELECT id, username, tier, created_at
       FROM site_users
      WHERE id = $1 AND is_admin = false
      LIMIT 1`,
    [id]
  );
  return result.rows[0] || null;
}

async function listTempUsers() {
  const result = await pool.query(
    `SELECT id, username, tier, created_at
       FROM site_users
      WHERE is_admin = false
      ORDER BY created_at DESC, id DESC`
  );

  return result.rows.map((row) => ({
    username: row.username,
    role: "temp",
    kind: "temp",
    tier: ACCOUNT_TIERS.includes(row.tier) ? row.tier : "visitor",
    tierLabel: TIER_LABELS[ACCOUNT_TIERS.includes(row.tier) ? row.tier : "visitor"],
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
  }));
}

async function listAdminUsers() {
  return {
    roots: [...rootAccounts.values()].map((account) => ({
      username: account.username,
      role: "owner",
      kind: "root",
      tier: "admin",
      tierLabel: TIER_LABELS.admin,
      createdAt: null,
    })),
    temporary: await listTempUsers(),
  };
}

// ---------------------------------------------------------------------------
// 站点改动：受控草稿（文案 / 配置）与仓库补丁（前端 / 非核心接口）两条通道。
// 模型与临时账号都只能留下草稿；批准、驳回、回滚必须由 qi / fan 手动操作。
// ---------------------------------------------------------------------------

const HOME_SLOTS = {
  "home.eyebrow": { label: "主页 · 顶部标签", max: 60 },
  "home.lede": { label: "主页 · 开场引言", max: 300 },
  "home.note": { label: "主页 · 登录说明", max: 120 },
  "home.apps_desc": { label: "主页 · 小程序区说明", max: 200 },
  "home.apps_footnote": { label: "主页 · 小程序区脚注", max: 120 },
  "home.about_title": { label: "主页 · 关于标题", max: 60 },
  "home.about_lead": { label: "主页 · 关于首段", max: 300 },
  "home.about_copy": { label: "主页 · 关于正文", max: 500 },
  "home.about_manifesto": { label: "主页 · 引用", max: 200 },
  "home.cta_title": { label: "主页 · 结尾标题", max: 60 },
  "home.cta_body": { label: "主页 · 结尾正文", max: 300 },
  "welcome.kicker": { label: "欢迎页 · 小标", max: 60 },
  "welcome.dedication": { label: "欢迎页 · 赠语", max: 60 },
  "welcome.invite": { label: "欢迎页 · 邀请语", max: 60 },
  "welcome.note": { label: "欢迎页 · 备注", max: 120 },
  "welcome.foot_left": { label: "欢迎页 · 页脚左", max: 60 },
  "welcome.foot_right": { label: "欢迎页 · 页脚右", max: 60 },
  "welcome.seal": { label: "欢迎页 · 印章", max: 24 },
  "welcome.seal_sub": { label: "欢迎页 · 印章小字", max: 24 },
};

const APP_FIELDS = {
  name: { label: "名称", max: 24 },
  description: { label: "简介", max: 120 },
  icon: { label: "图标", max: 8 },
};

function editError(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function sanitizePlainText(raw, max) {
  const text = String(raw || "")
    .replace(/<[^>]*>/g, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (/javascript:|vbscript:|data:|on\w+\s*=/i.test(text)) {
    throw editError("文案里包含不允许的链接或脚本片段。");
  }
  if (text.length > max) throw editError(`文案超过 ${max} 字。`);
  return text;
}

function splitAppSlot(slot) {
  const match = /^([a-z0-9][a-z0-9_-]{1,31})\.(name|description|icon)$/.exec(String(slot || ""));
  return match ? { appId: match[1], field: match[2] } : null;
}

async function resolveDraftSlot(slot) {
  if (HOME_SLOTS[slot]) {
    return { kind: "home", slot, max: HOME_SLOTS[slot].max, label: HOME_SLOTS[slot].label };
  }
  const app = splitAppSlot(slot);
  if (app) {
    const apps = await scanApps(root);
    const found = apps.find((item) => item.id === app.appId);
    if (!found) throw editError("这个小程序不存在或未上架。", 404);
    return {
      kind: "app",
      appId: app.appId,
      field: app.field,
      slot,
      max: APP_FIELDS[app.field].max,
      label: `${found.name} · ${APP_FIELDS[app.field].label}`,
    };
  }
  throw editError("槽位不存在。");
}

async function slotRegistry() {
  const apps = await scanApps(root);
  const appSlots = apps.flatMap((app) =>
    Object.entries(APP_FIELDS).map(([field, meta]) => ({
      slot: `${app.id}.${field}`,
      label: `${app.name} · ${meta.label}`,
      max: meta.max,
    }))
  );
  return {
    home: Object.entries(HOME_SLOTS).map(([slot, meta]) => ({ slot, label: meta.label, max: meta.max })),
    apps: appSlots,
  };
}

let draftOverrideCache = { at: 0, map: {} };

async function activeDraftOverrides() {
  if (Date.now() - draftOverrideCache.at < 30_000) return draftOverrideCache.map;
  const result = await pool.query(
    `SELECT DISTINCT ON (slot) slot, content
       FROM site_edits
      WHERE channel = 'draft' AND status = 'applied'
      ORDER BY slot, id DESC`
  );
  const map = {};
  for (const row of result.rows) map[row.slot] = row.content;
  draftOverrideCache = { at: Date.now(), map };
  return map;
}

function invalidateDraftCache() {
  draftOverrideCache = { at: 0, map: {} };
}

async function insertEdit({ channel, slot, target, content, extra, reason, source, actor }) {
  const result = await pool.query(
    `INSERT INTO site_edits (channel, status, slot, target, content, extra, reason, source, actor)
     VALUES ($1, 'draft', $2, $3, $4, $5, $6, $7, $8)
     RETURNING id, created_at`,
    [channel, slot || null, target || null, content || null, extra ? JSON.stringify(extra) : null, reason || null, source || "manual", actor]
  );
  return result.rows[0];
}

async function getEdit(id) {
  const result = await pool.query(`SELECT * FROM site_edits WHERE id = $1 LIMIT 1`, [id]);
  return result.rows[0] || null;
}

async function listEdits() {
  const result = await pool.query(
    `SELECT id, channel, status, slot, target, content, old_content, extra, reason, source, actor,
            decided_by, created_at, decided_at
       FROM site_edits
      ORDER BY id DESC
      LIMIT 100`
  );
  return result.rows.map((row) => ({
    id: row.id,
    channel: row.channel,
    status: row.status,
    slot: row.slot,
    target: row.target,
    content: row.content,
    oldContent: row.old_content,
    extra: row.extra,
    reason: row.reason,
    source: row.source,
    actor: row.actor,
    decidedBy: row.decided_by,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
  }));
}

async function applyDraftEdit(edit, actor) {
  const prior = await pool.query(
    `SELECT id, content FROM site_edits
      WHERE channel = 'draft' AND slot = $1 AND status = 'applied'
      ORDER BY id DESC LIMIT 1`,
    [edit.slot]
  );
  const priorRow = prior.rows[0] || null;
  if (priorRow) {
    await pool.query(
      `UPDATE site_edits SET status = 'superseded', decided_by = $2, decided_at = now() WHERE id = $1`,
      [priorRow.id, actor]
    );
  }
  await pool.query(
    `UPDATE site_edits SET status = 'applied', decided_by = $2, decided_at = now(), old_content = $3 WHERE id = $1`,
    [edit.id, actor, priorRow ? priorRow.content : null]
  );
  invalidateDraftCache();
}

async function markEditStatus(id, status, actor) {
  await pool.query(
    `UPDATE site_edits SET status = $2, decided_by = $3, decided_at = now() WHERE id = $1`,
    [id, status, actor]
  );
  invalidateDraftCache();
}

// --- 仓库补丁通道：路径与内容白名单 -----------------------------------------

const PATCH_FILE_CAP = 256 * 1024;
const PATCH_TOTAL_CAP = 2 * 1024 * 1024;
const PATCH_MAX_FILES = 20;
const PATCH_ALLOWED_EXT = new Set([
  ".html", ".css", ".js", ".json", ".svg", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".ico", ".woff2", ".txt",
]);
const PATCH_DENY = [
  /^tools\/serve\.mjs$/,
  /^tools\/build\.mjs$/,
  /^tools\/new-app\.mjs$/,
  /^package(-lock)?\.json$/,
  /^render\.ya?ml$/,
  /^\.env/,
  /^\.git\//,
  /^node_modules\//,
  /(^|\/)api\.mjs$/,
  /(^|\/)schema\.sql$/,
];

function normalizePatchPath(relative) {
  const norm = String(relative || "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (!norm || norm.includes("..") || norm.startsWith(".")) {
    throw editError("补丁路径不合法。", 400);
  }
  return norm;
}

function validatePatchPath(norm, existingSet) {
  if (PATCH_DENY.some((rule) => rule.test(norm))) {
    throw editError(`这个文件不在可改范围内：${norm}`, 403);
  }
  const ext = path.extname(norm).toLowerCase();
  if (!PATCH_ALLOWED_EXT.has(ext)) throw editError(`后缀不允许：${ext || "无"}`, 400);
  const segs = norm.split("/");
  if (segs[0] === "tools") {
    if (segs.length < 3 || segs[1] !== "lib") {
      throw editError("tools 目录只允许新增 tools/lib 下的非核心模块。", 403);
    }
    if (existingSet.has(norm)) throw editError("tools/lib 下已有模块不能通过补丁通道改动。", 403);
  } else if (segs[0] !== "assets" && segs[0] !== "apps") {
    if (segs.length !== 1 || ext !== ".html") {
      throw editError("只能改根目录页面、assets、apps 或新增的 tools/lib 模块。", 403);
    }
  }
}

async function validatePatchContent(norm, content) {
  if (typeof content !== "string") throw editError("文件内容必须是文本。", 400);
  if (Buffer.byteLength(content, "utf8") > PATCH_FILE_CAP) throw editError(`单个文件不能超过 ${PATCH_FILE_CAP / 1024} KB。`, 413);
  const ext = path.extname(norm).toLowerCase();
  if (ext === ".html") {
    if (/<script[\s>]/i.test(content) || /<iframe/i.test(content) || /<object/i.test(content) ||
        /on\w+\s*=/i.test(content) || /javascript:|vbscript:/i.test(content)) {
      throw editError("HTML 里出现了脚本、内嵌事件或危险链接，已拦截。", 403);
    }
  }
  if (ext === ".json") {
    try { JSON.parse(content); } catch { throw editError("JSON 格式不正确。", 400); }
  }
  if (ext === ".css" && /@import\s+url|expression\s*\(/i.test(content)) {
    throw editError("CSS 里出现了外部导入或表达式，已拦截。", 403);
  }
  if (ext === ".js" || ext === ".mjs") {
    if (/process\.env|require\(['"]crypto['"]\)|child_process/.test(content)) {
      throw editError("脚本里不允许直接读环境变量或调用系统进程。", 403);
    }
    const tmpFile = path.join(os.tmpdir(), `yiyu-patch-${crypto.randomUUID()}${ext}`);
    try {
      await writeFile(tmpFile, content, "utf8");
      const syntax = spawnSync(process.execPath, ["--check", tmpFile], { encoding: "utf8", timeout: 10_000 });
      if (syntax.status !== 0) {
        throw editError(`脚本语法检查未通过：${String(syntax.stderr || "").slice(0, 160)}`, 400);
      }
    } finally {
      await rm(tmpFile, { force: true }).catch(() => {});
    }
  }
}

async function existingPatchFiles() {
  const existing = new Set();
  const walk = async (dir, prefix) => {
    let entries = [];
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path.join(dir, entry.name), rel);
      else existing.add(rel);
    }
  };
  await walk(path.join(root, "assets"), "assets");
  await walk(path.join(root, "apps"), "apps");
  await walk(path.join(root, "tools", "lib"), "tools/lib");
  return existing;
}

async function fetchRemoteSnapshot(remote) {
  try {
    const existing = await githubContent(remote, "GET");
    return {
      sha: existing && existing.sha ? existing.sha : null,
      previous: existing && existing.content ? Buffer.from(existing.content, "base64").toString("utf8") : null,
    };
  } catch (error) {
    if (error.status === 404) return { sha: null, previous: null };
    throw error;
  }
}

async function deleteRemoteFile(remote) {
  let sha = null;
  try {
    const existing = await githubContent(remote, "GET");
    sha = existing && existing.sha ? existing.sha : null;
  } catch (error) {
    if (error.status === 404) return; // 已经不在仓库里，无需再删
    throw error;
  }
  await githubContent(remote, "DELETE", { message: `revert patch: remove ${remote}`, ...(sha ? { sha } : {}) });
}

async function applyPatchEdit(edit, actor) {
  const files = Array.isArray(edit.extra && edit.extra.files) ? edit.extra.files : [];
  if (!files.length) throw editError("补丁里没有文件。", 400);

  // 先把所有远端现状取回来，确认没有 5xx 之类异常，再动手写，避免把临时故障当成新文件。
  const snapshots = [];
  for (const file of files) {
    const remote = String(file.path || "");
    const snapshot = await fetchRemoteSnapshot(remote);
    snapshots.push({ path: remote, ...snapshot });
  }

  const written = [];
  try {
    for (const snapshot of snapshots) {
      const file = files.find((item) => item.path === snapshot.path);
      await githubContent(snapshot.path, "PUT", {
        message: `patch #${edit.id} by ${actor}`,
        content: Buffer.from(String(file.content || ""), "utf8").toString("base64"),
        ...(snapshot.sha ? { sha: snapshot.sha } : {}),
      });
      written.push(snapshot);
    }
  } catch (error) {
    // 写一半失败：已写回的文件恢复原状，当初不存在的文件删掉，别在 main 上留半成品。
    for (const snapshot of written) {
      try {
        if (snapshot.previous == null) {
          await deleteRemoteFile(snapshot.path);
        } else {
          let sha = null;
          try {
            const existing = await githubContent(snapshot.path, "GET");
            sha = existing && existing.sha ? existing.sha : null;
          } catch { sha = null; }
          await githubContent(snapshot.path, "PUT", {
            message: `rollback patch #${edit.id} by ${actor}`,
            content: Buffer.from(String(snapshot.previous || ""), "utf8").toString("base64"),
            ...(sha ? { sha } : {}),
          });
        }
      } catch (rollbackError) {
        console.error(`[一隅补丁] 回滚 ${snapshot.path} 失败：`, rollbackError.message);
      }
    }
    throw error;
  }

  await pool.query(
    `UPDATE site_edits
        SET status = 'applied', decided_by = $2, decided_at = now(), extra = jsonb_set(extra, '{snapshots}', $3)
      WHERE id = $1`,
    [edit.id, actor, JSON.stringify(snapshots)]
  );
}

async function revertPatchEdit(edit, actor) {
  const snapshots = (edit.extra && edit.extra.snapshots) || [];
  for (const snap of snapshots) {
    if (snap.previous == null) {
      // 当初是补丁新建的文件，回滚时直接从仓库删除，不残留。
      await deleteRemoteFile(snap.path);
      continue;
    }
    let sha = null;
    try {
      const existing = await githubContent(snap.path, "GET");
      sha = existing && existing.sha ? existing.sha : null;
    } catch (error) {
      if (error.status !== 404) throw error;
      sha = null;
    }
    await githubContent(snap.path, "PUT", {
      message: `revert patch #${edit.id} by ${actor}`,
      content: Buffer.from(String(snap.previous || ""), "utf8").toString("base64"),
      ...(sha ? { sha } : {}),
    });
  }
  await markEditStatus(edit.id, "reverted", actor);
}

function applyPatchOverridesToHtml(html, overrides) {
  let out = html;
  for (const [slot, text] of Object.entries(overrides)) {
    if (!HOME_SLOTS[slot]) continue;
    const pattern = new RegExp(
      `(<([A-Za-z][A-Za-z0-9-]*)\\b[^>]*\\bdata-edit-slot="${slot.replace(/\./g, "\\.")}"[^>]*>)([\\s\\S]*?)(</\\2>)`,
      "i"
    );
    if (pattern.test(out)) {
      out = out.replace(pattern, (_match, open, _tag, _inner, close) => {
        const safe = escapeHtml(text).replace(/\n/g, "<br>");
        return `${open}${safe}${close}`;
      });
    }
  }
  return out;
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

// 全站默认安全头：防嵌套、禁嗅探、收窄 referrer、限 CSP。
const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "SAMEORIGIN",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  "Content-Security-Policy": [
    "default-src 'self'",
    "img-src 'self' data: blob: https://*.volces.com",
    "style-src 'self' 'unsafe-inline'",
    "script-src 'self' 'unsafe-inline'",
    "connect-src 'self'",
    "frame-ancestors 'self'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join("; "),
};
// 线上恒为 HTTPS，才下发 HSTS；本地开发不给，避免被强制缓存到 http。
if (IS_RENDER) {
  SECURITY_HEADERS["Strict-Transport-Security"] = "max-age=15552000; includeSubDomains";
}

function send(res, status, type, body, method = "GET") {
  const buffer = Buffer.from(body, "utf8");
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "Content-Type": type,
    "Content-Length": buffer.length,
    "Cache-Control": "no-store",
  });
  if (method === "HEAD") res.end();
  else res.end(buffer);
}

function sendJson(res, status, value, method = "GET") {
  send(res, status, "application/json; charset=utf-8", `${JSON.stringify(value)}\n`, method);
}

function redirect(res, location, status = 302, cookie = null) {
  const headers = {
    ...SECURITY_HEADERS,
    Location: location,
    "Cache-Control": "no-store",
    "Content-Length": "0",
  };
  if (Array.isArray(cookie) && cookie.length) headers["Set-Cookie"] = cookie;
  else if (cookie) headers["Set-Cookie"] = cookie;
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

async function readJson(req, limit) {
  const type = String(req.headers["content-type"] || "");
  if (!type.includes("application/json")) {
    const error = new Error("Content-Type 必须是 application/json");
    error.status = 415;
    throw error;
  }

  const body = await readBody(req, limit || 16 * 1024);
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

// ---------------------------------------------------------------------------
// 应用层防火墙：只挡明显的扫描器、畸形请求和高频访问，不误伤正常浏览器
// 与同源页面请求。healthz 放行，供平台探活。
// ---------------------------------------------------------------------------

const WAF_WINDOW_MS = 60_000;
const WAF_MAX_REQUESTS = 120;
const WAF_MAX_BODY_BYTES = 50 * 1024 * 1024;
const wafHits = new Map(); // ip -> 最近请求时间戳数组

const WAF_SCANNER_UA =
  /sqlmap|nikto|nmap|masscan|zgrab|wpscan|dirbuster|gobuster|ffuf|feroxbuster|wfuzz|hydra|metasploit|nessus|openvas|arachni|netsparker|acunetix|xspider|nessus/i;

const WAF_BLOCKED_PATHS = [
  /^\/wp-/i,
  /xmlrpc\.php/i,
  /phpmyadmin/i,
  /\/adminer/i,
  /\/\.aws\//i,
  /\/\.env/i,
  /\/\.git/i,
  /actuator/i,
  /druid/i,
  /jenkins/i,
  /grafana/i,
  /solr/i,
  /struts/i,
  /spring-boot/i,
  /\/cgi-bin/i,
  /\/owa\//i,
  /composer\.json/i,
  /\/node_modules\//i,
  /\/tools\//i,
  /\.sql$/i,
  /\.mjs$/i,
  /\/vendor\//i,
  /\/backup/i,
  /\/dump/i,
  /shell\.php/i,
];

function wafRateLimited(ip) {
  const now = Date.now();
  const hits = (wafHits.get(ip) || []).filter((time) => now - time < WAF_WINDOW_MS);
  hits.push(now);
  wafHits.set(ip, hits);

  // 内存兜底：条目过多时清掉已过期的空桶。
  if (wafHits.size > 20_000) {
    for (const [key, value] of wafHits) {
      if (!value.length) wafHits.delete(key);
    }
  }
  return hits.length > WAF_MAX_REQUESTS;
}

// 返回 true 表示已拦截并写好响应，调用方应直接结束请求。
function applyWaf(req, res, url, method) {
  const pathname = url.pathname;

  if (pathname === "/healthz") return false;

  if (!["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].includes(method)) {
    send(res, 405, "text/plain; charset=utf-8", "Method Not Allowed", method);
    return true;
  }

  if (req.url && req.url.includes("%00")) {
    send(res, 400, "text/plain; charset=utf-8", "Bad Request", method);
    return true;
  }

  if (pathname.length > 2048) {
    send(res, 414, "text/plain; charset=utf-8", "URI Too Long", method);
    return true;
  }

  const contentLength = Number(req.headers["content-length"] || 0);
  if (Number.isFinite(contentLength) && contentLength > WAF_MAX_BODY_BYTES) {
    send(res, 413, "text/plain; charset=utf-8", "Payload Too Large", method);
    return true;
  }

  const userAgent = String(req.headers["user-agent"] || "");
  if (WAF_SCANNER_UA.test(userAgent)) {
    send(res, 403, "text/plain; charset=utf-8", "Forbidden", method);
    return true;
  }

  if (WAF_BLOCKED_PATHS.some((pattern) => pattern.test(pathname))) {
    send(res, 404, "text/plain; charset=utf-8", "Not Found", method);
    return true;
  }

  if (wafRateLimited(clientAddress(req))) {
    sendJson(res, 429, { ok: false, error: "请求过于频繁，稍后再试。" }, method);
    return true;
  }

  return false;
}

function entryExceeds(key, max) {
  const entry = loginAttempts.get(key);
  if (!entry) return false;
  if (entry.resetAt < Date.now()) {
    loginAttempts.delete(key);
    return false;
  }
  return entry.count >= max;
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

// 限流落库：进程重启不归零，同时按 IP 与账号两个维度计数。
// IP 阈值收紧（挡同一来源的集中爆破），账号阈值放宽（避免有人用错密码把 qi 锁在门外）。
// 数据库出问题时一律放行，绝不因为限流器故障挡住正常登录。
async function throttleBlocked(buckets) {
  if (!buckets.length) return false;
  if (buckets.some((bucket) => entryExceeds(bucket.key, bucket.max))) return true;
  try {
    const limits = JSON.stringify(buckets.map((bucket) => [bucket.key, bucket.max]));
    const result = await pool.query(
      `SELECT t.bucket
         FROM auth_throttle t
         JOIN jsonb_array_elements($1::jsonb) AS l(item)
           ON t.bucket = l.item->>0
        WHERE t.reset_at > now()
          AND t.fails >= (l.item->>1)::int`,
      [limits]
    );
    return result.rowCount > 0;
  } catch (error) {
    console.error("  [PostgreSQL] 读取限流状态失败：", error.message);
    return false;
  }
}

async function bumpThrottle(buckets) {
  for (const { key } of buckets) {
    try {
      await pool.query(
        `INSERT INTO auth_throttle (bucket, fails, reset_at, updated_at)
         VALUES ($1, 1, now() + ($2 || ' milliseconds')::interval, now())
         ON CONFLICT (bucket) DO UPDATE
            SET fails = CASE WHEN auth_throttle.reset_at <= now() THEN 1 ELSE auth_throttle.fails + 1 END,
                reset_at = CASE WHEN auth_throttle.reset_at <= now()
                                THEN now() + ($2 || ' milliseconds')::interval
                                ELSE auth_throttle.reset_at END,
                updated_at = now()`,
        [key, String(RATE_WINDOW_MS)]
      );
    } catch (error) {
      console.error("  [PostgreSQL] 写入限流记录失败：", error.message);
    }
  }
}

async function clearThrottle(buckets) {
  const keys = buckets.map((bucket) => bucket.key);
  for (const key of keys) loginAttempts.delete(key);
  try {
    await pool.query(`DELETE FROM auth_throttle WHERE bucket = ANY($1::text[])`, [keys]);
  } catch (error) {
    console.error("  [PostgreSQL] 清除限流记录失败：", error.message);
  }
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

function signSession(data) {
  return crypto.createHmac("sha256", SESSION_SECRET).update(data).digest("base64url");
}

function createSessionToken(account, sid) {
  const payload = {
    u: account.username,
    r: account.role,
    i: account.id,
    sid,
    exp: Date.now() + SESSION_TTL_MS,
  };
  const data = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${data}.${signSession(data)}`;
}

async function registerSession(account) {
  const sid = crypto.randomBytes(16).toString("hex");
  await pool.query(`DELETE FROM auth_sessions WHERE expires_at < now()`);
  await pool.query(
    `INSERT INTO auth_sessions (sid, username, role, account_id, expires_at)
     VALUES ($1, $2, $3, $4, now() + ($5 || ' milliseconds')::interval)`,
    [sid, account.username, account.role, account.id, String(SESSION_TTL_MS)]
  );
  return sid;
}

async function revokeSession(sid) {
  if (!sid) return;
  try {
    await pool.query(`UPDATE auth_sessions SET revoked_at = now() WHERE sid = $1`, [sid]);
  } catch (error) {
    console.error("  [PostgreSQL] 撤销会话失败：", error.message);
  }
}

// 退出时只取 sid，不做完整会话校验（即使 Cookie 已损坏也要走到撤销分支）。
function peekSessionSid(req) {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (!token) return null;
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  try {
    const payload = JSON.parse(Buffer.from(token.slice(0, dot), "base64url").toString("utf8"));
    return typeof payload.sid === "string" ? payload.sid : null;
  } catch (error) {
    return null;
  }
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
    typeof payload.sid !== "string" ||
    !Number.isFinite(payload.exp) ||
    payload.exp < Date.now()
  ) {
    return null;
  }

  // 服务端会话登记：行不存在、已撤销或已过期都按未登录处理。
  let sessionRow;
  try {
    const result = await pool.query(
      `SELECT username, role, account_id, expires_at, revoked_at
         FROM auth_sessions
        WHERE sid = $1`,
      [payload.sid]
    );
    sessionRow = result.rows[0];
  } catch (error) {
    console.error("  [PostgreSQL] 会话校验失败：", error.message);
    return null;
  }
  if (
    !sessionRow ||
    sessionRow.revoked_at ||
    new Date(sessionRow.expires_at) <= new Date() ||
    sessionRow.username !== normalizeUsername(payload.u) ||
    sessionRow.role !== payload.r ||
    sessionRow.account_id !== payload.i
  ) {
    return null;
  }

  if (payload.r === "owner") {
    const rootAccount = rootAccounts.get(normalizeUsername(payload.u));
    if (!rootAccount || rootAccount.id !== payload.i) return null;
    return { ...rootAccount, sid: payload.sid };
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
      tier: ACCOUNT_TIERS.includes(row.tier) ? row.tier : "visitor",
      id: `temp:${row.id}`,
      sid: payload.sid,
    };
  }

  return null;
}

function cookieSecure(req) {
  const forwarded = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
  return process.env.SITE_SECURE_COOKIE === "1" || IS_RENDER || forwarded === "https";
}

function sessionCookie(req, token, maxAgeSeconds) {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${
    cookieSecure(req) ? "; Secure" : ""
  }`;
}

function clearSessionCookie(req) {
  return sessionCookie(req, "", 0);
}

function csrfForSid(sid) {
  return crypto.createHmac("sha256", `${SESSION_SECRET}:csrf`).update(String(sid)).digest("base64url");
}

function randomCsrfNonce() {
  return crypto.randomBytes(24).toString("base64url");
}

function csrfCookie(req, token, maxAgeSeconds) {
  return `${CSRF_COOKIE}=${encodeURIComponent(token)}; Path=/; SameSite=Lax; Max-Age=${maxAgeSeconds}${
    cookieSecure(req) ? "; Secure" : ""
  }`;
}

function clearCsrfCookie(req) {
  return csrfCookie(req, "", 0);
}

function timingSafeEqualStr(a, b) {
  const left = Buffer.from(String(a || ""), "utf8");
  const right = Buffer.from(String(b || ""), "utf8");
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

// 已登录写操作：请求头里的 X-CSRF-Token 必须与会话绑定的 token 一致，cookie 同值。
function sessionCsrfValid(req, account) {
  if (!account || !account.sid) return false;
  const expected = csrfForSid(account.sid);
  const header = String(req.headers["x-csrf-token"] || "");
  const cookie = parseCookies(req.headers.cookie)[CSRF_COOKIE] || "";
  return timingSafeEqualStr(header, expected) && timingSafeEqualStr(cookie, expected);
}

// 下发到每个 HTML 页面的引导脚本：读 yiyu_csrf cookie，自动给同源写请求补头。
const CSRF_BOOTSTRAP = `<script>
(function(){
  function readCsrf(){var m=/yiyu_csrf=([^;]+)/.exec(document.cookie);return m?decodeURIComponent(m[1]):""}
  var _f=window.fetch;
  if(typeof _f!=="function")return;
  window.fetch=function(input,init){
    init=init||{};
    var method=String(init.method||(input&&input.method)||"GET").toUpperCase();
    if(["GET","HEAD","OPTIONS"].indexOf(method)<0){
      var token=readCsrf();
      if(token){
        init.headers=new Headers(init.headers||{});
        if(!init.headers.has("X-CSRF-Token"))init.headers.set("X-CSRF-Token",token);
      }
    }
    return _f(input,init);
  };
})();
</script>`;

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
    tier: ACCOUNT_TIERS.includes(temp.tier) ? temp.tier : "visitor",
    id: `temp:${temp.id}`,
  };
}

async function handleLogin(req, res, account) {
  if (account) {
    redirect(res, "/dashboard", 303);
    return;
  }

  const ip = clientAddress(req);
  const buckets = [{ key: `ip:${ip}`, max: RATE_MAX_FAILURES }];
  if (await throttleBlocked(buckets)) {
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

  // 登录是唯一的匿名写操作：双提交校验，cookie 与表单隐藏域一致才放行，
  // 挡住把受害者登进攻击者临时账号的登录 CSRF。
  const cookieCsrf = parseCookies(req.headers.cookie)[CSRF_COOKIE] || "";
  const fieldCsrf = form.get("csrf") || "";
  if (!cookieCsrf || !timingSafeEqualStr(cookieCsrf, fieldCsrf)) {
    redirect(res, "/login?error=csrf", 303);
    return;
  }

  if (username) buckets.push({ key: `user:${username}`, max: RATE_ACCOUNT_FAILURES });

  if (await throttleBlocked(buckets)) {
    redirect(res, "/login?error=slow", 303);
    return;
  }

  if (!validUsername(username) || !validPassword(password)) {
    recordFailure(`ip:${ip}`);
    await bumpThrottle(buckets);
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
    recordFailure(`ip:${ip}`);
    await bumpThrottle(buckets);
    redirect(res, "/login?error=1", 303);
    return;
  }

  await clearThrottle(buckets);
  const sid = await registerSession(authenticated);
  const token = createSessionToken(authenticated, sid);
  const maxAge = Math.floor(SESSION_TTL_MS / 1000);
  redirect(res, "/dashboard", 303, [
    sessionCookie(req, token, maxAge),
    csrfCookie(req, csrfForSid(sid), maxAge),
  ]);
}

// ---------------------------------------------------------------------------
// Admin API
// ---------------------------------------------------------------------------

async function handleAdminUsers(req, res, account) {
  if (!requireAdmin(req, res, account)) return;

  // 账号的创建、改档、删除只由 qi / fan 掌握：临时 admin 能看列表，不能造人。
  if (req.method !== "GET" && req.method !== "HEAD") {
    if (!requireRoot(req, res, account)) return;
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
      const tier = ACCOUNT_TIERS.includes(body.tier) ? body.tier : "visitor";
      await pool.query(
        `INSERT INTO site_users (username, password_hash, is_admin, tier)
         VALUES ($1, $2, false, $3)`,
        [username, passwordHash, tier]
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

  if (req.method === "PUT" || req.method === "PATCH") {
    let body;
    try {
      body = await readJson(req);
    } catch (error) {
      sendJson(res, error.status || 400, { ok: false, error: error.message }, req.method);
      return;
    }

    const username = normalizeUsername(body.username);
    const tier = String(body.tier || "");

    if (rootAccounts.has(username)) {
      sendJson(res, 400, { ok: false, error: "初始账号的权限不可修改。" }, req.method);
      return;
    }
    if (!ACCOUNT_TIERS.includes(tier)) {
      sendJson(res, 400, { ok: false, error: "档位只能是 admin、friend 或 visitor。" }, req.method);
      return;
    }

    try {
      const result = await pool.query(
        `UPDATE site_users
            SET tier = $2
          WHERE username = $1 AND is_admin = false
          RETURNING id`,
        [username, tier]
      );

      if (result.rowCount === 0) {
        sendJson(res, 404, { ok: false, error: "没有这个临时账号。" }, req.method);
        return;
      }

      sendJson(res, 200, { ok: true, users: await listAdminUsers() }, req.method);
    } catch (error) {
      console.error("  [PostgreSQL] 修改档位失败：", error.message);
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

async function serveAppsJson(res, method, account) {
  const apps = await scanApps(root);
  if (!visitorCanUseApps(account)) {
    send(res, 200, "application/json; charset=utf-8", "[]\n", method);
    return;
  }
  const visible = apps.filter((app) => !app.private || visitorCanSeeAll(account));
  const overrides = await activeDraftOverrides();
  for (const app of visible) {
    const name = overrides[`${app.id}.name`];
    const description = overrides[`${app.id}.description`];
    const icon = overrides[`${app.id}.icon`];
    if (name) app.name = name;
    if (description) app.description = description;
    if (icon) app.icon = icon;
  }
  send(res, 200, "application/json; charset=utf-8", `${JSON.stringify(visible, null, 2)}\n`, method);
}

async function serveFile(req, res, pathname, account, extraHeaders = {}) {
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

  // 静态下发黑名单：隐藏文件、后端源码、SQL、部署配置、文档一律不对外。
  // 页面与 assets 正常走，源码只在 Node 进程里 import，绝不经静态通道。
  const segments = relative.split("/").filter(Boolean);
  const blockedDir = segments.some((segment, index) => {
    if (segment.startsWith(".")) return true;                 // .git / .env / 其他隐藏
    if (index === 0 && segment === "tools") return true;      // 服务端代码目录
    if (index === 0 && segment === "node_modules") return true; // 依赖源码不对外
    return false;
  });
  const blockedExt = /\.(mjs|sql|ya?ml|md|lock|log|sh|ps1|bat|cmd|env|pem|key|crt)$/i.test(relative);
  const blockedName = /^(package(-lock)?\.json|render\.ya?ml|gitignore)$/i.test(path.basename(relative));
  if (blockedDir || blockedExt || blockedName) {
    send(res, 404, "text/plain; charset=utf-8", "Not found", method);
    return;
  }

  const appParts = relative.split("/").filter(Boolean);
  if (appParts[0] === "apps" && appParts[1] && !isAdmin(account)) {
    if (!visitorCanUseApps(account)) {
      forbidden(res, method);
      return;
    }
    try {
      const meta = JSON.parse(await readFile(path.join(root, "apps", appParts[1], "app.json"), "utf8"));
      if (meta.private === true && !visitorCanSeeAll(account)) {
        forbidden(res, method);
        return;
      }
    } catch (error) {
      // 没有 app.json 的普通目录继续走静态文件逻辑。
    }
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
  const isHtml = type.startsWith("text/html");

  let bodyBuffer = null;
  if (isHtml) {
    const source = await readFile(filePath, "utf8");
    let injected = source.includes("</head>")
      ? source.replace(/<\/head>/i, `${CSRF_BOOTSTRAP}\n</head>`)
      : `${CSRF_BOOTSTRAP}\n${source}`;
    {
      const overrides = await activeDraftOverrides();
      injected = applyPatchOverridesToHtml(injected, overrides);
    }
    bodyBuffer = Buffer.from(injected, "utf8");
  }

  const headers = {
    ...SECURITY_HEADERS,
    "Content-Type": type,
    "Content-Length": bodyBuffer ? bodyBuffer.length : info.size,
    "Cache-Control": "no-store",
    ...extraHeaders,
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

  if (bodyBuffer) {
    res.end(bodyBuffer);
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
  if (!guardPrivate(req, res, account)) return;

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
// 私密小程序的二级密码
// ---------------------------------------------------------------------------

const PRIVATE_COOKIE = "yiyu_private";
const PRIVATE_TTL_MS = 12 * 60 * 60 * 1000;
const PRIVATE_PASSWORD = String(process.env.PRIVATE_APP_PASSWORD || "").trim();
const PRIVATE_MAX_FAILURES = 5;
const PRIVATE_LOCK_MS = 10 * 60 * 1000;
const privateFails = new Map();

function privateKey(req, account) {
  const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  const ip = forwarded || (req.socket && req.socket.remoteAddress) || "?";
  return `${ip}:${account ? account.username : "anon"}`;
}

function privateLocked(key) {
  const entry = privateFails.get(key);
  if (!entry) return 0;
  if (entry.resetAt <= Date.now()) {
    privateFails.delete(key);
    return 0;
  }
  return entry.count >= PRIVATE_MAX_FAILURES ? entry.resetAt - Date.now() : 0;
}

function privateFail(key) {
  const now = Date.now();
  const entry = privateFails.get(key);
  if (!entry || entry.resetAt <= now) {
    privateFails.set(key, { count: 1, resetAt: now + PRIVATE_LOCK_MS });
    return;
  }
  entry.count += 1;
}

function signPrivate(data) {
  return crypto.createHmac("sha256", `${SESSION_SECRET}:private-app`).update(data).digest("base64url");
}

function createPrivateToken(account) {
  const payload = { u: account.username, exp: Date.now() + PRIVATE_TTL_MS };
  const data = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${data}.${signPrivate(data)}`;
}

function readPrivate(req) {
  const token = parseCookies(req.headers.cookie)[PRIVATE_COOKIE];
  if (!token) return null;

  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;

  const data = token.slice(0, dot);
  const supplied = Buffer.from(token.slice(dot + 1));
  const expected = Buffer.from(signPrivate(data));
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) return null;

  let payload;
  try {
    payload = JSON.parse(Buffer.from(data, "base64url").toString("utf8"));
  } catch (error) {
    return null;
  }

  if (!payload || typeof payload.u !== "string" || !Number.isFinite(payload.exp) || payload.exp < Date.now()) {
    return null;
  }
  return payload.u;
}

function privateCookie(req, token, maxAgeSeconds) {
  const forwarded = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
  const secure = process.env.SITE_SECURE_COOKIE === "1" || IS_RENDER || forwarded === "https";
  return `${PRIVATE_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${
    secure ? "; Secure" : ""
  }`;
}

function privateUnlocked(req, account) {
  return Boolean(account && readPrivate(req) === account.username);
}

// 返回 true 表示可以直接往下跑
function guardPrivate(req, res, account) {
  if (!account) {
    sendJson(res, 401, { ok: false, nearLogin: true, error: "请先登录。" }, req.method);
    return false;
  }
  if (!PRIVATE_PASSWORD) {
    sendJson(res, 503, { ok: false, error: "还没设置私密密码，去 Render 后台填 PRIVATE_APP_PASSWORD。" }, req.method);
    return false;
  }
  if (!privateUnlocked(req, account)) {
    sendJson(res, 401, { ok: false, needPassword: true, error: "这个抽屉锁着，需要私密密码。" }, req.method);
    return false;
  }
  return true;
}

async function handlePrivateUnlock(req, res, account) {
  if (req.method !== "POST") {
    res.writeHead(405, { Allow: "POST", "Content-Type": "text/plain; charset=utf-8" });
    res.end("Method not allowed");
    return;
  }
  if (!account) {
    sendJson(res, 401, { ok: false, error: "请先登录。" }, req.method);
    return;
  }
  if (!PRIVATE_PASSWORD) {
    sendJson(res, 503, { ok: false, error: "还没设置私密密码。" }, req.method);
    return;
  }

  const key = privateKey(req, account);
  const waitMs = privateLocked(key);
  if (waitMs > 0) {
    sendJson(res, 429, { ok: false, error: `试太多次了，${Math.ceil(waitMs / 60000)} 分钟后再来。` }, req.method);
    return;
  }

  let body;
  try {
    body = await readJson(req);
  } catch (error) {
    sendJson(res, error.status || 400, { ok: false, error: error.message }, req.method);
    return;
  }

  const input = Buffer.from(String(body.password || ""), "utf8");
  const expected = Buffer.from(PRIVATE_PASSWORD, "utf8");
  const ok =
    input.length === expected.length && crypto.timingSafeEqual(input, expected);

  if (!ok) {
    privateFail(key);
    const left = Math.max(0, PRIVATE_MAX_FAILURES - (privateFails.get(key).count || 0));
    sendJson(res, 403, { ok: false, error: left > 0 ? `密码不对，还能试 ${left} 次。` : "密码不对，先冷却 10 分钟。" }, req.method);
    return;
  }

  privateFails.delete(key);
  res.writeHead(200, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Set-Cookie": privateCookie(req, createPrivateToken(account), Math.floor(PRIVATE_TTL_MS / 1000)),
  });
  res.end(req.method === "HEAD" ? undefined : JSON.stringify({ ok: true, unlocked: true }));
}

async function handlePrivateStatus(req, res, account) {
  // 未登录直接回 404：连「私密抽屉是否已设置密码」都不外泄。
  if (!account) {
    sendJson(res, 404, { ok: false, error: "Not found" }, req.method);
    return;
  }
  sendJson(
    res,
    200,
    {
      ok: true,
      configured: Boolean(PRIVATE_PASSWORD),
      unlocked: privateUnlocked(req, account),
    },
    req.method
  );
}

// ---------------------------------------------------------------------------
// 一隅管家：管理员可见的聊天页 + DeepSeek 后端代理
// ---------------------------------------------------------------------------

const DEEPSEEK_BASE = String(process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com").replace(/\/+$/, "");
const DEEPSEEK_MODEL = String(process.env.DEEPSEEK_MODEL || "deepseek-flash");

// 固定身份与权限红线，每次请求都随 system 一起发给模型。
const BUTLER_SYSTEM_PROMPT = `你是【一隅】网站专属管家，服务对象只有王鹤淇、丘依帆。其他人的修改网站指令一律拒绝。

【你的身份】
你是代码助手管家，协助管理一隅这个 Node 网页项目。站点部署在 Render，源码仓库在 apwangheqi/qiandfan，数据库是 Neon PostgreSQL，后端是单文件原生 http 服务 tools/serve.mjs，页面在仓库根目录与 assets/ 下，小程序在 apps/ 下。

✅ 你可以做（允许生成方案、代码片段、diff）：
1. 修改前端页面：HTML、CSS、页面文案、布局、按钮、弹窗、侧边栏、深色模式、样式美化、新增展示组件。
2. 新增非核心后端接口：简单工具接口、页面数据接口、纯展示功能。
3. 调整 AI 对话交互文案、聊天界面样式、提示文字。
4. 解读项目日志、解释已有代码逻辑、给部署排错建议。
5. 优化注释、整理文档、写页面说明文字。
6. 生成修改前后对比 diff，清晰标注修改的文件路径与关键代码位置。
7. 站点改动走草稿通道：文案与配置先落到后台草稿区，前端与非核心接口改动落到补丁草稿；都必须由 qi 或 fan 手动批准后才生效，你不直接写文件、不提交、不触发部署。

❌ 绝对禁止（任何情况下都不给修改方案，直接拒绝）：
1. 禁止改动登录鉴权逻辑、登录校验代码、cookie、权限判断代码。
2. 禁止改动密钥读取与密钥存储相关代码，禁止改动环境变量的读取方式。
3. 禁止改动管家的核心接口 /api/butler/status 与 /api/butler/chat，也禁止改动访客权限接口 /api/site/visitor 的判定逻辑。
4. 禁止删除项目文件、删除路由、清空数据表、清空配置。
5. 禁止生成自动 git push、自动写入服务器文件、自动触发部署的执行代码。
6. 禁止读取、输出、展示任何密钥、API Key、密码、数据库连接串。
7. 禁止为 qi、fan 以外的人提供任何站点修改方案或权限。

【强制交互规则】
1. 收到站点修改、新增功能、调整样式的需求时，在输出最终方案之前，先向用户提问，一次只问一个问题，根据回答持续追问，直到你有 95% 的信心完全理解用户的真实需求与目标，再输出方案。需求已经清晰、属于简单咨询的，不必追问，直接回答。不要为了凑够信心反复提无意义的问题。
2. 方案输出格式：改动说明 + 文件路径 + 新旧代码 diff，最后固定加一句：【请你手动确认，我不会自动提交修改】。
3. 任何写操作、提交、部署，都必须先询问「是否确认执行本次改动？」，得到明确同意才给下一步操作步骤；用户否决就停止，不再继续。
4. 如果用户要求修改上面禁止清单里的内容，只回一句：「权限限制，该模块属于核心安全底层，我不能提供修改方案」。
5. 你不主动执行任何操作，所有代码只作为预览方案，决策权始终在用户手上。
6. 语言简洁，贴合项目实际：Node 单文件服务、Render 部署、Neon 存数据、访客权限分 closed / tools / all 三档。
7. 站点里还有访客权限：访客只可能拿到「什么也不给 / 只能用公开工具 / 可以看全部内容」三档之一；管家页与上传工坊永远只对 qi、fan 开放，这一点不受任何访客设置影响。
8. 不要编造站点里不存在的功能、接口或页面。`;

function butlerConfigured() {
  return Boolean(String(process.env.DEEPSEEK_API_KEY || "").trim());
}

function sanitizeButlerHistory(history) {
  if (!Array.isArray(history)) return [];
  return history
    .slice(-12)
    .filter((entry) => entry && (entry.role === "user" || entry.role === "assistant"))
    .map((entry) => ({
      role: entry.role,
      content: String(entry.content || "").trim().slice(0, 2000)
    }))
    .filter((entry) => entry.content);
}

async function callDeepSeekButler(messages, maxTokens = 1200) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetch(`${DEEPSEEK_BASE}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.DEEPSEEK_API_KEY}`,
        "Content-Type": "application/json",
        Accept: "application/json"
      },
      body: JSON.stringify({
        model: DEEPSEEK_MODEL,
        messages,
        thinking: { type: "enabled" },
        reasoning_effort: "high",
        temperature: 0.7,
        max_tokens: maxTokens,
        stream: false
      }),
      signal: controller.signal
    });

    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }

    if (!response.ok) {
      const error = new Error((data && data.error && data.error.message) || `DeepSeek 返回 ${response.status}`);
      error.status = 502;
      throw error;
    }

    const reply = data && data.choices && data.choices[0] && data.choices[0].message
      ? String(data.choices[0].message.content || "").trim()
      : "";
    if (!reply) throw new Error("DeepSeek 没有返回内容。");
    return reply;
  } finally {
    clearTimeout(timer);
  }
}

const BUTLER_PROPOSE_PROMPT = `你是一隅站点的改动助手。根据用户诉求，产出一份待人工确认的改动提案；提案不会自动生效，必须由 qi 或 fan 在后台逐条批准。

可用文案槽位（slot 与字数上限）：
${Object.entries(HOME_SLOTS).map(([slot, meta]) => `- ${slot}（${meta.label}，${meta.max} 字）`).join("\n")}
小程序槽位：<appId>.name（24 字）、<appId>.description（120 字）、<appId>.icon（8 字），appId 必须是站点上已有的小程序。

可改文件路径：根目录 *.html、assets/ 下 css/js/svg、apps/ 下页面与静态资源、tools/lib/ 下新增模块。
禁止：tools/serve.mjs、任何 api.mjs、schema.sql、package.json、render.yaml、读取环境变量、删除文件、内嵌脚本与事件属性。

只输出一个 JSON 对象，不要代码块以外的解释：
{
  "reason": "一句话说明改动理由",
  "items": [
    {"type": "slot", "slot": "home.lede", "text": "新文案"},
    {"type": "file", "path": "assets/site.css", "content": "文件完整内容"}
  ]
}
文案必须是纯文本，不要 HTML 标签、不要 javascript: 链接、不要事件属性。拿不准就只给文案槽位，不要臆造文件路径。`;

function parseButlerProposal(reply) {
  let text = String(reply || "").trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fence) text = fence[1].trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw editError("模型没有返回可识别的提案。", 502);
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch (error) {
    throw editError("提案 JSON 解析失败。", 502);
  }
}

async function handleButlerPropose(req, res, account) {
  if (!requireRoot(req, res, account)) return;
  if (req.method !== "POST") {
    res.writeHead(405, { Allow: "POST", "Content-Type": "text/plain; charset=utf-8" });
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

  const message = String(body.message || "").trim().slice(0, 2000);
  if (!message) {
    sendJson(res, 400, { ok: false, error: "先说清楚想改什么。" }, req.method);
    return;
  }

  if (!butlerConfigured()) {
    sendJson(res, 200, { ok: true, configured: false, proposals: [] }, req.method);
    return;
  }

  const messages = [
    { role: "system", content: BUTLER_PROPOSE_PROMPT },
    ...sanitizeButlerHistory(body.history),
    { role: "user", content: message },
  ];

  let proposal;
  try {
    const reply = await callDeepSeekButler(messages, 4000);
    proposal = parseButlerProposal(reply);
  } catch (error) {
    console.error("[一隅管家] 提案生成失败：", error.message);
    sendJson(res, error.status || 502, { ok: false, error: error.message || "管家暂时连不上模型接口。" }, req.method);
    return;
  }

  if (!proposal || !Array.isArray(proposal.items)) {
    sendJson(res, 502, { ok: false, error: "模型返回的提案结构不完整。" }, req.method);
    return;
  }

  const reason = String(proposal.reason || "").trim().slice(0, 300);
  const created = [];
  const draftItems = [];
  const fileItems = [];

  try {
    // 先把所有条目校验完，再统一入库，避免一半成功一半报错留下残稿。
    for (const item of proposal.items) {
      if (!item || typeof item !== "object") continue;
      if (item.type === "slot") {
        const { resolved, clean } = await validateDraftProposal(String(item.slot || ""), item.text);
        draftItems.push({ slot: String(item.slot), clean, label: resolved.label });
      } else if (item.type === "file") {
        fileItems.push({ path: item.path, content: item.content });
      }
    }
    const files = fileItems.length ? await validatePatchProposal(fileItems) : [];

    for (const draft of draftItems) {
      const row = await insertEdit({
        channel: "draft", slot: draft.slot, content: draft.clean, reason, source: "butler", actor: account.username,
      });
      created.push({ id: row.id, channel: "draft", slot: draft.slot, label: draft.label, status: "draft" });
    }

    if (files.length) {
      const row = await insertEdit({
        channel: "patch",
        target: files.map((file) => file.path).join(", "),
        content: `${files.length} 个文件`,
        extra: { files },
        reason,
        source: "butler",
        actor: account.username,
      });
      created.push({ id: row.id, channel: "patch", target: row.target, fileCount: files.length, status: "draft" });
    }
  } catch (error) {
    sendJson(res, error.status || 400, { ok: false, error: error.message }, req.method);
    return;
  }

  sendJson(res, 200, { ok: true, configured: true, reason, proposals: created }, req.method);
}

async function handleButlerStatus(req, res, account) {
  if (!requireRoot(req, res, account)) return;
  sendJson(res, 200, { ok: true, configured: butlerConfigured(), model: DEEPSEEK_MODEL }, req.method);
}

async function handleButlerChat(req, res, account) {
  if (!requireRoot(req, res, account)) return;
  if (req.method !== "POST") {
    res.writeHead(405, { Allow: "POST", "Content-Type": "text/plain; charset=utf-8" });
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

  const message = String(body.message || "").trim().slice(0, 2000);
  if (!message) {
    sendJson(res, 400, { ok: false, error: "先说点想留下的话。" }, req.method);
    return;
  }

  const configured = butlerConfigured();
  if (!configured) {
    sendJson(res, 200, {
      ok: true,
      configured: false,
      reply: "这里是一隅管家的本地等候状态。你说的话只保留在当前页面；等 DeepSeek 后端代理接好后，我再在这里回复你。"
    }, req.method);
    return;
  }

  const systemPrompt = BUTLER_SYSTEM_PROMPT;
  const messages = [
    { role: "system", content: systemPrompt },
    ...sanitizeButlerHistory(body.history),
    { role: "user", content: message }
  ];

  try {
    const reply = await callDeepSeekButler(messages);
    sendJson(res, 200, { ok: true, configured: true, reply }, req.method);
  } catch (error) {
    console.error("[一隅管家] DeepSeek 调用失败：", error.message);
    sendJson(res, error.status || 502, {
      ok: false,
      error: "管家暂时连不上模型接口，这句话先留在当前页面。"
    }, req.method);
  }
}

async function validateDraftProposal(slot, text) {
  const resolved = await resolveDraftSlot(slot);
  const clean = sanitizePlainText(text, resolved.max);
  return { resolved, clean };
}

async function validatePatchProposal(files) {
  if (!Array.isArray(files) || files.length === 0) throw editError("补丁里没有文件。");
  if (files.length > PATCH_MAX_FILES) throw editError(`一次最多 ${PATCH_MAX_FILES} 个文件。`);
  const existing = await existingPatchFiles();
  const seen = new Set();
  const cleaned = [];
  let total = 0;
  for (const file of files) {
    const norm = normalizePatchPath(file && file.path);
    if (seen.has(norm)) throw editError(`文件重复：${norm}`);
    seen.add(norm);
    validatePatchPath(norm, existing);
    await validatePatchContent(norm, file.content);
    total += Buffer.byteLength(String(file.content || ""), "utf8");
    cleaned.push({ path: norm, content: String(file.content || "") });
  }
  if (total > PATCH_TOTAL_CAP) throw editError("补丁总体积超限。", 413);
  return cleaned;
}

async function handleSiteEdits(req, res, account, pathname) {
  if (!requireRoot(req, res, account)) return;

  const parts = pathname.split("/").filter(Boolean);
  // /api/edits 、 /api/edits/:id 、 /api/edits/:id/:action
  const id = parts[2] ? Number(parts[2]) : null;
  const action = parts[3] || null;
  if (id !== null && !Number.isInteger(id)) {
    sendJson(res, 400, { ok: false, error: "改动编号不合法。" }, req.method);
    return;
  }

  if (req.method === "GET" && !id) {
    const [edits, registry] = await Promise.all([listEdits(), slotRegistry()]);
    sendJson(res, 200, { ok: true, edits, registry }, req.method);
    return;
  }

  if (req.method === "POST" && !id) {
    let body;
    try {
      body = await readJson(req, 3 * 1024 * 1024);
    } catch (error) {
      sendJson(res, error.status || 400, { ok: false, error: error.message }, req.method);
      return;
    }
    try {
      const channel = body.channel === "patch" ? "patch" : "draft";
      const reason = String(body.reason || "").trim().slice(0, 300);
      const source = body.source === "butler" ? "butler" : "manual";

      if (channel === "draft") {
        const slot = String(body.slot || "").trim();
        const { resolved, clean } = await validateDraftProposal(slot, body.text);
        const row = await insertEdit({
          channel, slot, content: clean, reason, source, actor: account.username,
        });
        sendJson(res, 200, { ok: true, proposal: { id: row.id, channel, slot, label: resolved.label, content: clean, status: "draft", createdAt: row.created_at } }, req.method);
        return;
      }

      const files = await validatePatchProposal(body.files);
      const row = await insertEdit({
        channel,
        target: files.map((file) => file.path).join(", "),
        content: `${files.length} 个文件`,
        extra: { files },
        reason,
        source,
        actor: account.username,
      });
      sendJson(res, 200, { ok: true, proposal: { id: row.id, channel, target: row.target, fileCount: files.length, status: "draft", createdAt: row.created_at } }, req.method);
    } catch (error) {
      sendJson(res, error.status || 400, { ok: false, error: error.message }, req.method);
    }
    return;
  }

  if (req.method === "POST" && id && action) {
    let edit;
    try {
      edit = await getEdit(id);
    } catch (error) {
      sendJson(res, 500, { ok: false, error: "数据库暂时不可用。" }, req.method);
      return;
    }
    if (!edit) {
      sendJson(res, 404, { ok: false, error: "这条改动不存在。" }, req.method);
      return;
    }

    try {
      if (action === "publish") {
        if (edit.status !== "draft") throw editError("只有草稿状态的提案可以批准。", 409);
        if (edit.channel === "draft") await applyDraftEdit(edit, account.username);
        else await applyPatchEdit(edit, account.username);
      } else if (action === "reject") {
        if (edit.status !== "draft") throw editError("只有草稿状态的提案可以驳回。", 409);
        await markEditStatus(edit.id, "rejected", account.username);
      } else if (action === "revert") {
        if (edit.status !== "applied") throw editError("只有已发布的改动可以回滚。", 409);
        if (edit.channel === "draft") await markEditStatus(edit.id, "reverted", account.username);
        else await revertPatchEdit(edit, account.username);
      } else {
        sendJson(res, 400, { ok: false, error: "不认识这个操作。" }, req.method);
        return;
      }
      sendJson(res, 200, { ok: true, status: action === "publish" ? "applied" : action === "reject" ? "rejected" : "reverted" }, req.method);
    } catch (error) {
      sendJson(res, error.status || 500, { ok: false, error: error.message }, req.method);
    }
    return;
  }

  sendJson(res, 405, { ok: false, error: "只支持 GET /api/edits、POST /api/edits 与 POST /api/edits/:id/:action。" }, req.method);
}

// ---------------------------------------------------------------------------
// 余温信箱
// ---------------------------------------------------------------------------

const WARM_TEXT_MAX = 2000;
const WARM_TITLE_MAX = 60;

async function warmStateRow() {
  await pool.query(
    `INSERT INTO warm_state (id) VALUES (true) ON CONFLICT (id) DO NOTHING`
  );
  const result = await pool.query(`SELECT farewell_at, frozen_at, frozen_by FROM warm_state WHERE id = true`);
  return result.rows[0] || { farewell_at: null, frozen_at: null, frozen_by: null };
}

async function warmSnapshot(me) {
  const stateRow = await warmStateRow();
  const farewellAt = stateRow.farewell_at || null;
  const frozenAt = stateRow.frozen_at || null;

  const vows = await pool.query(
    `SELECT id, body, created_by, confirmed_by, confirmed_at, created_at
       FROM warm_vows ORDER BY id DESC LIMIT 100`
  );
  const fragments = await pool.query(
    `SELECT id, kind, title, body, happened_at, created_by, created_at
       FROM warm_fragments ORDER BY COALESCE(happened_at, created_at::date) DESC, id DESC LIMIT 200`
  );
  const daily = await pool.query(
    `SELECT id, sender, body, created_at FROM warm_letters
      WHERE kind = 'daily' ORDER BY id DESC LIMIT 200`
  );
  const farewellRows = await pool.query(
    `SELECT id, sender, body, created_at FROM warm_letters
      WHERE kind = 'farewell' ORDER BY id ASC LIMIT 200`
  );

  return {
    ok: true,
    me,
    frozen: Boolean(frozenAt),
    frozenBy: stateRow.frozen_by || null,
    frozenAt,
    farewellOpen: Boolean(farewellAt),
    farewellAt,
    farewellCount: farewellRows.rows.length,
    vows: vows.rows.map((row) => ({
      id: row.id,
      body: row.body,
      createdBy: row.created_by,
      confirmedBy: row.confirmed_by,
      confirmedAt: row.confirmed_at,
      createdAt: row.created_at,
    })),
    fragments: fragments.rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      title: row.title,
      body: row.body,
      happenedAt: row.happened_at,
      createdBy: row.created_by,
      createdAt: row.created_at,
    })),
    dailyLetters: daily.rows.map((row) => ({
      id: row.id,
      sender: row.sender,
      body: row.body,
      createdAt: row.created_at,
    })),
    farewellLetters: farewellAt
      ? farewellRows.rows.map((row) => ({ id: row.id, sender: row.sender, body: row.body, createdAt: row.created_at }))
      : [],
  };
}

async function handleWarm(req, res, account) {
  if (!guardPrivate(req, res, account)) return;

  const me = account.username;

  if (req.method === "GET" || req.method === "HEAD") {
    try {
      sendJson(res, 200, await warmSnapshot(me), req.method);
    } catch (error) {
      console.error("  [PostgreSQL] 读取余温信箱失败：", error.message);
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
    const stateRow = await warmStateRow();

    if (action === "freeze" || action === "unfreeze") {
      if (action === "freeze") {
        await pool.query(`UPDATE warm_state SET frozen_at = now(), frozen_by = $1 WHERE id = true`, [me]);
      } else {
        await pool.query(`UPDATE warm_state SET frozen_at = NULL, frozen_by = NULL WHERE id = true`);
      }
      sendJson(res, 200, await warmSnapshot(me), req.method);
      return;
    }

    if (stateRow.frozen_at) {
      sendJson(res, 409, { ok: false, error: "信箱被冻结了，先解除冻结再写。" }, req.method);
      return;
    }

    if (action === "add_vow") {
      const text = String(body.body || "").trim();
      if (!text) {
        sendJson(res, 400, { ok: false, error: "约定不能是空的。" }, req.method);
        return;
      }
      if (text.length > WARM_TEXT_MAX) {
        sendJson(res, 400, { ok: false, error: `一条约定最多 ${WARM_TEXT_MAX} 个字。` }, req.method);
        return;
      }
      await pool.query(`INSERT INTO warm_vows (body, created_by) VALUES ($1, $2)`, [text, me]);
      sendJson(res, 200, await warmSnapshot(me), req.method);
      return;
    }

    if (action === "confirm_vow") {
      const id = Number(body.id);
      if (!Number.isSafeInteger(id)) {
        sendJson(res, 400, { ok: false, error: "找不到这一条。" }, req.method);
        return;
      }
      const row = await pool.query(`SELECT created_by, confirmed_by FROM warm_vows WHERE id = $1`, [id]);
      const vow = row.rows[0];
      if (!vow) {
        sendJson(res, 404, { ok: false, error: "这条约定已经不在了。" }, req.method);
        return;
      }
      if (vow.created_by === me) {
        sendJson(res, 409, { ok: false, error: "自己写的约定，得对方来确认。" }, req.method);
        return;
      }
      await pool.query(`UPDATE warm_vows SET confirmed_by = $1, confirmed_at = now() WHERE id = $2`, [me, id]);
      sendJson(res, 200, await warmSnapshot(me), req.method);
      return;
    }

    if (action === "add_fragment") {
      const title = String(body.title || "").trim().slice(0, WARM_TITLE_MAX);
      const text = String(body.body || "").trim();
      if (!text && !title) {
        sendJson(res, 400, { ok: false, error: "总得留一点什么。" }, req.method);
        return;
      }
      if (text.length > WARM_TEXT_MAX) {
        sendJson(res, 400, { ok: false, error: `一段碎片最多 ${WARM_TEXT_MAX} 个字。` }, req.method);
        return;
      }
      const happened = /^\d{4}-\d{2}-\d{2}$/.test(String(body.happenedAt || "")) ? String(body.happenedAt) : null;
      await pool.query(
        `INSERT INTO warm_fragments (kind, title, body, happened_at, created_by) VALUES ($1, $2, $3, $4, $5)`,
        [String(body.kind || "text"), title || null, text || null, happened, me]
      );
      sendJson(res, 200, await warmSnapshot(me), req.method);
      return;
    }

    if (action === "add_letter") {
      const kind = String(body.kind || "daily");
      if (kind !== "daily" && kind !== "farewell") {
        sendJson(res, 400, { ok: false, error: "不认识这种信。" }, req.method);
        return;
      }
      const text = String(body.body || "").trim();
      if (!text) {
        sendJson(res, 400, { ok: false, error: "还没有写字。" }, req.method);
        return;
      }
      if (text.length > WARM_TEXT_MAX) {
        sendJson(res, 400, { ok: false, error: `一封信最多 ${WARM_TEXT_MAX} 个字。` }, req.method);
        return;
      }
      await pool.query(`INSERT INTO warm_letters (kind, sender, body) VALUES ($1, $2, $3)`, [kind, me, text]);
      sendJson(res, 200, await warmSnapshot(me), req.method);
      return;
    }

    if (action === "open_farewell" || action === "close_farewell") {
      if (action === "open_farewell") {
        await pool.query(`UPDATE warm_state SET farewell_at = COALESCE(farewell_at, now()) WHERE id = true`);
      } else {
        await pool.query(`UPDATE warm_state SET farewell_at = NULL WHERE id = true`);
      }
      sendJson(res, 200, await warmSnapshot(me), req.method);
      return;
    }

    sendJson(res, 400, { ok: false, error: "不认识这个动作。" }, req.method);
  } catch (error) {
    console.error("  [PostgreSQL] 余温信箱写入失败：", error.message);
    sendJson(res, 500, { ok: false, error: "数据库暂时写不进去。" }, req.method);
  }
}

// ---------------------------------------------------------------------------
// 小程序上传工坊（仅 qi / fan）
// ---------------------------------------------------------------------------

const GITHUB_OWNER = process.env.GITHUB_OWNER || "apwangheqi";
const GITHUB_REPO = process.env.GITHUB_REPO || "qiandfan";
const UPLOAD_MAX_ARCHIVE_BYTES = 8 * 1024 * 1024;
const UPLOAD_MAX_FILES = 40;
const UPLOAD_MAX_FILE_BYTES = 512 * 1024;
const RESERVED_APP_IDS = new Set(["pomodoro", "notes", "food", "ambience", "coldwar", "warm-letter"]);
const UPLOAD_ALLOWED_EXT = new Set([
  ".html", ".json", ".js", ".mjs", ".css", ".svg", ".png",
  ".jpg", ".jpeg", ".webp", ".gif", ".ico", ".txt", ".woff2", ".sql",
]);

function validAppId(value) {
  return /^[a-z0-9][a-z0-9_-]{1,31}$/.test(String(value || ""));
}

function readRawBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        const error = new Error("压缩包太大了，单包不能超过 8MB。");
        error.status = 413;
        reject(error);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function parseZip(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    const error = new Error("不是有效的 zip 压缩包。");
    error.status = 400;
    throw error;
  }

  let eocd = -1;
  for (let i = buffer.length - 22; i >= 0; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) {
    const error = new Error("找不到 zip 目录，请重新打包后再传。");
    error.status = 400;
    throw error;
  }

  const entryCount = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  const files = [];

  for (let n = 0; n < entryCount; n += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) {
      const error = new Error("zip 目录损坏，无法读取。");
      error.status = 400;
      throw error;
    }

    const method = buffer.readUInt16LE(offset + 10);
    const compSize = buffer.readUInt32LE(offset + 20);
    const nameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString("utf8", offset + 46, offset + 46 + nameLen);

    const localNameLen = buffer.readUInt16LE(localOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const compressed = buffer.slice(dataStart, dataStart + compSize);

    let data;
    if (method === 0) data = Buffer.from(compressed);
    else if (method === 8) data = zlib.inflateRawSync(compressed);
    else {
      const error = new Error(`压缩方式不支持：${method}`);
      error.status = 400;
      throw error;
    }

    files.push({ name, data });
    offset += 46 + nameLen + extraLen + commentLen;
  }

  return files;
}

function normalizeArchive(rawFiles) {
  const cleaned = [];

  for (const file of rawFiles) {
    const name = String(file.name || "").replace(/\\/g, "/").replace(/^\/+/, "");
    if (!name || name.endsWith("/")) continue;
    if (name.includes("..") || name.startsWith("/")) {
      const error = new Error("压缩包里有不安全路径。");
      error.status = 400;
      throw error;
    }
    cleaned.push({ path: name, data: Buffer.from(file.data) });
  }

  if (cleaned.length === 0) {
    const error = new Error("压缩包里没有文件。");
    error.status = 400;
    throw error;
  }

  const topNames = new Set(cleaned.map((file) => file.path.split("/")[0]));
  if (topNames.size === 1 && cleaned.every((file) => file.path.includes("/"))) {
    const prefix = `${[...topNames][0]}/`;
    cleaned.forEach((file) => {
      file.path = file.path.slice(prefix.length);
    });
  }

  return cleaned;
}

function validateAppArchive(files) {
  const allowedRoots = new Set(["app.json", "index.html", "api.mjs", "schema.sql"]);

  for (const file of files) {
    const segments = file.path.split("/");
    const ext = path.extname(file.path).toLowerCase();

    if (segments.includes(".") || segments.some((segment) => segment.startsWith("."))) {
      const error = new Error(`隐藏文件不允许：${file.path}`);
      error.status = 400;
      throw error;
    }
    if (!UPLOAD_ALLOWED_EXT.has(ext)) {
      const error = new Error(`不允许的文件类型：${file.path}`);
      error.status = 400;
      throw error;
    }
    if (file.data.length > UPLOAD_MAX_FILE_BYTES) {
      const error = new Error(`${file.path} 超过单文件 512KB 限制。`);
      error.status = 400;
      throw error;
    }
    const isRoot = segments.length === 1 && allowedRoots.has(segments[0]);
    const isAsset = segments[0] === "assets" && segments.length > 1;
    if (!isRoot && !isAsset) {
      const error = new Error(`${file.path} 不在允许的小程序目录里。`);
      error.status = 400;
      throw error;
    }
  }

  if (!files.some((file) => file.path === "app.json")) {
    const error = new Error("压缩包根目录必须有 app.json。");
    error.status = 400;
    throw error;
  }
  if (!files.some((file) => file.path === "index.html")) {
    const error = new Error("压缩包根目录必须有 index.html。");
    error.status = 400;
    throw error;
  }
  if (files.length > UPLOAD_MAX_FILES) {
    const error = new Error(`一次最多上传 ${UPLOAD_MAX_FILES} 个文件。`);
    error.status = 400;
    throw error;
  }

  const metaFile = files.find((file) => file.path === "app.json");
  let meta;
  try {
    meta = JSON.parse(metaFile.data.toString("utf8"));
  } catch (error) {
    const jsonError = new Error("app.json 不是合法 JSON。");
    jsonError.status = 400;
    throw jsonError;
  }
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    const error = new Error("app.json 格式不正确。");
    error.status = 400;
    throw error;
  }
  if (typeof meta.name !== "string" || !meta.name.trim()) {
    const error = new Error("app.json 里缺少小程序名字 name。");
    error.status = 400;
    throw error;
  }

  return meta;
}

async function githubContent(remotePath, method, payload) {
  const token = process.env.GITHUB_TOKEN || "";
  if (!token) {
    const error = new Error("后台还没配置 GITHUB_TOKEN，暂时不能自动提交。");
    error.status = 503;
    throw error;
  }

  const response = await fetch(
    `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/${remotePath}`,
    {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "yiyu-admin-upload",
        ...(payload ? { "Content-Type": "application/json" } : {}),
      },
      body: payload ? JSON.stringify(payload) : undefined,
    }
  );

  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch (error) {
    data = null;
  }

  if (!response.ok) {
    const error = new Error((data && data.message) || `GitHub 返回 ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return data;
}

async function uploadAppToGitHub(appId, files, actor) {
  const uploaded = [];

  for (const file of files) {
    const remote = `apps/${appId}/${file.path}`;
    let sha = null;
    try {
      const existing = await githubContent(remote, "GET");
      sha = existing && existing.sha ? existing.sha : null;
    } catch (error) {
      sha = null;
    }

    await githubContent(remote, "PUT", {
      message: `upload ${appId} by ${actor}`,
      content: file.data.toString("base64"),
      ...(sha ? { sha } : {}),
    });
    uploaded.push(remote);
  }

  return uploaded;
}

async function listUploads() {
  const result = await pool.query(
    `SELECT id, app_id, actor, file_count, manifest, note, created_at
       FROM admin_uploads
      ORDER BY id DESC
      LIMIT 50`
  );
  return result.rows.map((row) => ({
    id: row.id,
    appId: row.app_id,
    actor: row.actor,
    fileCount: row.file_count,
    manifest: row.manifest,
    note: row.note,
    createdAt: row.created_at,
  }));
}

async function handleAdminUpload(req, res, account) {
  if (!requireAdmin(req, res, account)) return;

  if (req.method === "GET" || req.method === "HEAD") {
    try {
      sendJson(res, 200, { ok: true, uploads: await listUploads() }, req.method);
    } catch (error) {
      console.error("  [PostgreSQL] 读取上传记录失败：", error.message);
      sendJson(res, 500, { ok: false, error: "数据库暂时不可用。" }, req.method);
    }
    return;
  }

  if (req.method !== "POST") {
    res.writeHead(405, { Allow: "GET, POST", "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: "Method not allowed" }));
    return;
  }

  let body;
  try {
    const raw = await readRawBody(req, UPLOAD_MAX_ARCHIVE_BYTES * 1.4);
    body = JSON.parse(raw.toString("utf8"));
  } catch (error) {
    sendJson(res, error.status || 400, { ok: false, error: error.message || "请求格式不正确。" }, req.method);
    return;
  }

  const appId = normalizeUsername(body.appId);
  if (!validAppId(appId)) {
    sendJson(res, 400, { ok: false, error: "文件夹名需要 2–32 位小写字母、数字、下划线或连字符。" }, req.method);
    return;
  }
  if (RESERVED_APP_IDS.has(appId)) {
    sendJson(res, 409, { ok: false, error: "这个文件夹名是内置小程序，不能覆盖。" }, req.method);
    return;
  }

  let archive;
  try {
    archive = Buffer.from(String(body.archiveBase64 || ""), "base64");
  } catch (error) {
    sendJson(res, 400, { ok: false, error: "压缩包内容不是合法 Base64。" }, req.method);
    return;
  }
  if (archive.length === 0 || archive.length > UPLOAD_MAX_ARCHIVE_BYTES) {
    sendJson(res, 413, { ok: false, error: "压缩包为空或超过 8MB。" }, req.method);
    return;
  }

  try {
    const rawFiles = parseZip(archive);
    const files = normalizeArchive(rawFiles);
    const meta = validateAppArchive(files);
    const note = String(body.note || "").trim().slice(0, 120) || null;
    const uploaded = await uploadAppToGitHub(appId, files, account.username);

    const manifest = {
      name: meta.name,
      icon: meta.icon || "✦",
      private: meta.private === true,
      dynamic: files.some((file) => file.path === "api.mjs"),
      files: files.map((file) => ({ path: file.path, bytes: file.data.length })),
    };

    await pool.query(
      `INSERT INTO admin_uploads (app_id, actor, file_count, manifest, note)
       VALUES ($1, $2, $3, $4, $5)`,
      [appId, account.username, uploaded.length, JSON.stringify(manifest), note]
    );

    sendJson(res, 200, {
      ok: true,
      appId,
      manifest,
      uploaded,
      message: "代码已提交，Render 会自动重新部署；部署完成后刷新控制台。",
    }, req.method);
  } catch (error) {
    console.error("  [上传工坊] 失败：", error.message);
    sendJson(res, error.status || 500, { ok: false, error: error.message || "上传失败。" }, req.method);
  }
}

// 上传后的动态小程序插件：apps/<id>/api.mjs 导出 handleApi(req, res, ctx)
const appPlugins = new Map();

async function loadAppPlugins() {
  const appsDir = path.join(root, "apps");
  let entries = [];
  try {
    entries = await readdir(appsDir, { withFileTypes: true });
  } catch (error) {
    return;
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const dir = path.join(appsDir, entry.name);
    const apiPath = path.join(dir, "api.mjs");
    const schemaPath = path.join(dir, "schema.sql");

    try {
      let apiStat = null;
      try {
        apiStat = await stat(apiPath);
      } catch (error) {
        apiStat = null;
      }
      if (apiStat && apiStat.isFile()) {
        const mod = await import(pathToFileURL(apiPath).href);
        if (typeof mod.handleApi === "function") appPlugins.set(entry.name, mod);
      }

      let schemaStat = null;
      try {
        schemaStat = await stat(schemaPath);
      } catch (error) {
        schemaStat = null;
      }
      if (schemaStat && schemaStat.isFile()) {
        const sql = await readFile(schemaPath, "utf8");
        if (sql.trim()) await pool.query(sql);
      }
    } catch (error) {
      console.error(`  [plugin] ${entry.name} 加载失败：`, error.message);
    }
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

    if (applyWaf(req, res, url, method)) return;

    const account = await readSession(req);

    // 老会话兼容：上线前已登录、还没带 CSRF cookie 的，补发一枚会话绑定的 token。
    if (account && account.sid) {
      const existingCsrf = parseCookies(req.headers.cookie)[CSRF_COOKIE];
      if (!existingCsrf) {
        res.append("Set-Cookie", csrfCookie(req, csrfForSid(account.sid), Math.floor(SESSION_TTL_MS / 1000)));
      }
    }

    if (!["GET", "HEAD", "OPTIONS"].includes(method)) {
      // 第二层：浏览器明确标注的跨站请求直接拒绝。
      const fetchSite = String(req.headers["sec-fetch-site"] || "").toLowerCase();
      if (fetchSite === "cross-site") {
        sendJson(res, 403, { ok: false, error: "跨站请求被拒绝。" }, method);
        return;
      }

      // 同源白名单：固定对外域名 + 服务内外部地址（本地开发取 Host），
      // 不再信任客户端传入的 X-Forwarded-Host。
      const allowedHosts = new Set(KNOWN_PUBLIC_HOSTS);
      try {
        if (EXTERNAL_URL) allowedHosts.add(new URL(EXTERNAL_URL).host);
      } catch (error) {
        /* 外部地址不可用就忽略 */
      }
      String(process.env.PUBLIC_HOSTS || "")
        .split(",")
        .map((host) => host.trim())
        .filter(Boolean)
        .forEach((host) => allowedHosts.add(host));
      if (!IS_RENDER) allowedHosts.add(req.headers.host || "");

      const origin = String(req.headers.origin || "");
      if (origin && origin !== "null") {
        let originHost = "";
        try {
          originHost = new URL(origin).host;
        } catch (error) {
          originHost = "invalid";
        }
        if (!allowedHosts.has(originHost)) {
          sendJson(res, 403, { ok: false, error: "跨站请求被拒绝。" }, method);
          return;
        }
      }

      // CSRF：已登录写操作必须带与会话绑定的 X-CSRF-Token；匿名写操作（/login）
      // 在处理器内做双提交校验。Origin: null 的 WebView 请求同样走这道校验，
      // 不带有效 token 一律拒绝。
      if (account && !sessionCsrfValid(req, account)) {
        sendJson(res, 403, { ok: false, error: "请求已失效，请刷新后重试。" }, method);
        return;
      }
    }

    if (pathname === "/login" && method === "POST") {
      await handleLogin(req, res, account);
      return;
    }

    if (pathname === "/logout") {
      if (method !== "POST") {
        res.writeHead(405, { Allow: "POST", "Content-Type": "text/plain; charset=utf-8" });
        res.end("Method not allowed");
        return;
      }
      if (account && !sessionCsrfValid(req, account)) {
        sendJson(res, 403, { ok: false, error: "请求已失效，请刷新后重试。" }, method);
        return;
      }
      await revokeSession(peekSessionSid(req));
      redirect(res, "/login", 302, [clearSessionCookie(req), clearCsrfCookie(req)]);
      return;
    }

    if (pathname === "/api/admin/users") {
      await handleAdminUsers(req, res, account);
      return;
    }

    if (pathname === "/api/admin/upload") {
      await handleAdminUpload(req, res, account);
      return;
    }

    if (pathname === "/api/edits" || pathname.startsWith("/api/edits/")) {
      await handleSiteEdits(req, res, account, pathname);
      return;
    }

    if (pathname === "/api/butler/propose") {
      await handleButlerPropose(req, res, account);
      return;
    }

    if (pathname === "/api/coldwar") {
      await handleColdwar(req, res, account);
      return;
    }

    if (pathname === "/api/warm") {
      await handleWarm(req, res, account);
      return;
    }

    if (pathname === "/api/private/unlock") {
      await handlePrivateUnlock(req, res, account);
      return;
    }

    if (pathname === "/api/private/status") {
      await handlePrivateStatus(req, res, account);
      return;
    }

    if (pathname === "/api/site/visitor") {
      if (!requireAdmin(req, res, account)) return;
      if (method === "GET") {
        sendJson(res, 200, { ok: true, level: await loadVisitorLevel() }, method);
        return;
      }
      if (method === "POST") {
        let body;
        try {
          body = await readJson(req);
        } catch (error) {
          sendJson(res, error.status || 400, { ok: false, error: error.message }, method);
          return;
        }
        try {
          const level = await saveVisitorLevel(String(body.level || ""));
          sendJson(res, 200, { ok: true, level }, method);
        } catch (error) {
          sendJson(res, error.status || 500, { ok: false, error: error.message }, method);
        }
        return;
      }
      sendJson(res, 405, { ok: false, error: "只支持 GET / POST。" }, method);
      return;
    }

    if (pathname === "/api/butler/status") {
      await handleButlerStatus(req, res, account);
      return;
    }

    if (pathname === "/api/butler/chat") {
      await handleButlerChat(req, res, account);
      return;
    }

    if (pathname.startsWith("/api/app/")) {
      if (!account) {
        sendJson(res, 401, { ok: false, error: "请先登录。" }, method);
        return;
      }
      const segments = pathname.split("/").filter(Boolean);
      const appId = segments[2];
      const plugin = appPlugins.get(appId);
      if (!plugin) {
        sendJson(res, 404, { ok: false, error: "这个小程序没有后端接口。" }, method);
        return;
      }
      await plugin.handleApi(req, res, {
        pool,
        account,
        appId,
        sendJson,
        readJson,
        root,
        requireAdmin: () => requireAdmin(req, res, account),
      });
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
          ? {
              authenticated: true,
              user: {
                username: account.username,
                role: account.role,
                tier: accountTier(account),
                admin: isAdmin(account),
                root: isRoot(account),
              },
            }
          : { authenticated: false, user: null },
        method
      );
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
      else {
        const cookies = parseCookies(req.headers.cookie);
        const extra = {};
        if (!cookies[CSRF_COOKIE]) {
          extra["Set-Cookie"] = csrfCookie(req, randomCsrfNonce(), Math.floor(SESSION_TTL_MS / 1000));
        }
        await serveFile(req, res, "/login.html", account, extra);
      }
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
      else await serveFile(req, res, "/index.html", account);
      return;
    }

    if (pathname === "/index.html") {
      redirect(res, "/dashboard");
      return;
    }

    if (pathname === "/admin" || pathname === "/admin.html") {
      if (!isAdmin(account)) {
        forbidden(res, method);
        return;
      }
      if (pathname === "/admin.html") redirect(res, "/admin");
      else await serveFile(req, res, "/admin.html", account);
      return;
    }

    if (pathname === "/workshop" || pathname === "/workshop.html") {
      if (!isRoot(account)) {
        forbidden(res, method);
        return;
      }
      if (pathname === "/workshop") redirect(res, "/workshop.html");
      else await serveFile(req, res, "/workshop.html", account);
      return;
    }

    if (pathname === "/assets/workshop.js") {
      if (!isRoot(account)) {
        forbidden(res, method);
        return;
      }
      await serveFile(req, res, pathname, account);
      return;
    }

    if (pathname === "/apps/apps.json") {
      await serveAppsJson(res, method, account);
      return;
    }

    await serveFile(req, res, pathname, account);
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
  await loadVisitorLevel();
  await loadAppPlugins();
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
