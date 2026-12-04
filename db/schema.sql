-- 一隅 · 临时账号表
-- 主账号 qi / fan 来自环境变量，不写入这张表。
-- 临时账号只存 bcrypt 哈希，不存明文密码。

CREATE TABLE IF NOT EXISTS site_users (
  id SERIAL PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  is_admin BOOLEAN DEFAULT false,
  created_at TIMESTAMP DEFAULT now()
);

-- 冷战ing · 冷战会话与信封
-- 冷战进行中时，信封内容不返回给前端；和好后才一起打开。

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
