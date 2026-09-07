CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS clips (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  storage_key     text NOT NULL UNIQUE,
  source_file     text,
  bytes           bigint,
  content_type    text,
  movie           text,
  start_sec       real,
  end_sec         real,
  description     text,
  emotional_tone  text,
  key_entities    text,
  moment_type     text,
  tiktok_appeal   text,
  manual          boolean NOT NULL DEFAULT false,
  tags            text[]  NOT NULL DEFAULT '{}',
  likes           int     NOT NULL DEFAULT 0,
  comments        int     NOT NULL DEFAULT 0,
  shares          int     NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS clips_movie_idx       ON clips(movie);
CREATE INDEX IF NOT EXISTS clips_created_at_idx  ON clips(created_at DESC);
CREATE INDEX IF NOT EXISTS clips_tags_gin_idx    ON clips USING gin(tags);
CREATE INDEX IF NOT EXISTS clips_appeal_high_idx ON clips(tiktok_appeal) WHERE tiktok_appeal = 'HIGH';
