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
