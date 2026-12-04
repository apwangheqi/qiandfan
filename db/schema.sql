-- 一隅 · 临时账号表
-- 主账号 qi / fan 来自环境变量，不写入这张表。
-- 临时账号只存 bcrypt 哈希，不存明文密码。

CREATE TABLE IF NOT EXISTS site_users (
  id SERIAL PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  is_admin BOOLEAN DEFAULT false,
  tier TEXT NOT NULL DEFAULT 'visitor',
  created_at TIMESTAMP DEFAULT now()
);

-- 三档临时账号：admin 可进后台 / friend 可看全部小程序 / visitor 走访客规则
ALTER TABLE site_users ADD COLUMN IF NOT EXISTS tier TEXT NOT NULL DEFAULT 'visitor';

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

-- 站点设置：目前只存访客权限档位 closed / tools / all
CREATE TABLE IF NOT EXISTS site_settings (
  id BOOLEAN PRIMARY KEY DEFAULT true,
  visitor_level TEXT NOT NULL DEFAULT 'tools',
  updated_at TIMESTAMPTZ DEFAULT now()
);

