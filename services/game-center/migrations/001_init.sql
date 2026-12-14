-- 掼蛋平台 PostgreSQL 架构模板（Phase 2 接入持久化时使用）
-- 当前 Phase 1 使用内存存储（InMemoryStore）；此文件仅作为 IStore 的 PG 实现参考。

CREATE TABLE IF NOT EXISTS users (
  user_id       TEXT PRIMARY KEY,
  nickname      TEXT NOT NULL,
  token_hash    TEXT NOT NULL UNIQUE,
  created_at    BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS player_stats (
  user_id            TEXT PRIMARY KEY REFERENCES users(user_id),
  total_matches      INTEGER NOT NULL DEFAULT 0,
  wins               INTEGER NOT NULL DEFAULT 0,
  losses             INTEGER NOT NULL DEFAULT 0,
  double_down_rounds INTEGER NOT NULL DEFAULT 0,
  pass_a_count       INTEGER NOT NULL DEFAULT 0,
  ranked_matches     INTEGER NOT NULL DEFAULT 0,
  ranked_wins        INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS matches (
  match_id     TEXT PRIMARY KEY,
  room_kind    TEXT NOT NULL,
  ranked       BOOLEAN NOT NULL,
  finished_at  BIGINT NOT NULL,
  winner_team  SMALLINT NOT NULL,
  team_levels  SMALLINT[] NOT NULL,
  round_no     INTEGER NOT NULL,
  replay_code  TEXT NOT NULL,
  players      JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_matches_finished_at ON matches (finished_at DESC);
CREATE INDEX IF NOT EXISTS idx_matches_replay_code ON matches (replay_code);

-- 回放流水建议存对象存储（S3/OSS/COS），数据库只保存 replay_code 与引用
