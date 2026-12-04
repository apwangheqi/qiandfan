CREATE TABLE IF NOT EXISTS observation_records (
  id SERIAL PRIMARY KEY,
  username TEXT NOT NULL,
  source_text TEXT NOT NULL,
  style_hint TEXT,
  visual_tone TEXT,
  imagery TEXT,
  palette JSONB,
  prompt TEXT NOT NULL,
  image_url TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS observation_records_user_idx
  ON observation_records (username, id DESC);

CREATE TABLE IF NOT EXISTS observation_covers (
  id SERIAL PRIMARY KEY,
  username TEXT NOT NULL,
  brief TEXT,
  html TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS observation_covers_user_idx
  ON observation_covers (username, id DESC);
