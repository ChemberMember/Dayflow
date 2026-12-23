-- Planner sync: personal data of one user. No team query may read these tables; they are not joined
-- with projects or the team projection. Rollback: DROP TABLE the five tables below.

CREATE TABLE planner_tasks (
  id           uuid PRIMARY KEY,
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- last writer
  device_id    uuid NOT NULL,
  title        text NOT NULL DEFAULT '',
  icon         text NOT NULL DEFAULT 'pencil',
  color        text NOT NULL DEFAULT '#8d8d8d',
  day          text,
  start_min    integer,
  duration_min integer NOT NULL DEFAULT 30,
  rank         double precision NOT NULL DEFAULT 0,
  done         boolean NOT NULL DEFAULT false,
  fixed        boolean NOT NULL DEFAULT false,
  category     text,
  notes        text NOT NULL DEFAULT '',
  source       text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','mail','list','phone')),
  series_id    uuid,
  series_day   text,
  verdict      text CHECK (verdict IN ('done','partial','missed')),
  verdict_for  text NOT NULL DEFAULT '',
  created_ms   bigint NOT NULL DEFAULT 0,
  field_hlc    jsonb NOT NULL DEFAULT '{}'::jsonb,
  deleted      boolean NOT NULL DEFAULT false,
  hlc          text NOT NULL,
  server_seq   bigint NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX planner_tasks_user_seq ON planner_tasks(user_id, server_seq);
CREATE INDEX planner_tasks_user_day ON planner_tasks(user_id, day);
CREATE UNIQUE INDEX planner_tasks_occurrence ON planner_tasks(user_id, series_id, series_day) WHERE series_id IS NOT NULL AND NOT deleted;

CREATE TABLE planner_series (
  id           uuid PRIMARY KEY,
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id    uuid NOT NULL,
  title        text NOT NULL DEFAULT '',
  icon         text NOT NULL DEFAULT 'pencil',
  color        text NOT NULL DEFAULT '#8d8d8d',
  start_min    integer NOT NULL DEFAULT 0,
  duration_min integer NOT NULL DEFAULT 30,
  fixed        boolean NOT NULL DEFAULT false,
  category     text,
  notes        text NOT NULL DEFAULT '',
  start_day    text NOT NULL DEFAULT '',
  rule         jsonb NOT NULL DEFAULT '{}'::jsonb,
  skip_days    jsonb NOT NULL DEFAULT '[]'::jsonb,
  field_hlc    jsonb NOT NULL DEFAULT '{}'::jsonb,
  deleted      boolean NOT NULL DEFAULT false,
  hlc          text NOT NULL,
  server_seq   bigint NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX planner_series_user_seq ON planner_series(user_id, server_seq);

CREATE TABLE planner_suggestions (
  id             uuid PRIMARY KEY,
  user_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id      uuid NOT NULL,
  title          text NOT NULL DEFAULT '',
  icon           text NOT NULL DEFAULT 'mail',
  kind           text NOT NULL DEFAULT 'task' CHECK (kind IN ('task','event')),
  day            text,
  start_min      integer,
  duration_min   integer NOT NULL DEFAULT 30,
  fixed          boolean NOT NULL DEFAULT false,
  needs_research boolean NOT NULL DEFAULT false,
  optional       boolean NOT NULL DEFAULT true,
  source         text NOT NULL DEFAULT 'mail' CHECK (source IN ('mail','list')),
  created_ms     bigint NOT NULL DEFAULT 0,
  field_hlc      jsonb NOT NULL DEFAULT '{}'::jsonb,
  deleted        boolean NOT NULL DEFAULT false,
  hlc            text NOT NULL,
  server_seq     bigint NOT NULL,
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX planner_suggestions_user_seq ON planner_suggestions(user_id, server_seq);

CREATE TABLE planner_captures (
  id            uuid PRIMARY KEY,
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id     uuid NOT NULL,
  text          text NOT NULL DEFAULT '',
  created_ms    bigint NOT NULL DEFAULT 0,
  client_now    text NOT NULL DEFAULT '',
  tz_offset_min integer NOT NULL DEFAULT 0,
  local_day     text NOT NULL DEFAULT '',
  status        text NOT NULL DEFAULT 'new' CHECK (status IN ('new','claimed','done','failed','discarded')),
  claimed_by    uuid,
  claimed_ms    bigint,
  result        jsonb,
  field_hlc     jsonb NOT NULL DEFAULT '{}'::jsonb,
  deleted       boolean NOT NULL DEFAULT false,
  hlc           text NOT NULL,
  server_seq    bigint NOT NULL,
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX planner_captures_user_seq ON planner_captures(user_id, server_seq);

CREATE TABLE board_cards (
  id              uuid PRIMARY KEY,
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- the PC that owns the card
  device_id       uuid NOT NULL,
  title           text NOT NULL DEFAULT '',
  status          text NOT NULL DEFAULT 'queue' CHECK (status IN ('queue','working','waiting','review','done')),
  needs_me        boolean NOT NULL DEFAULT false,
  waiting_kind    text CHECK (waiting_kind IN ('question','permission','error','stopped')),
  planner_task_id uuid,
  updated_ms      bigint NOT NULL DEFAULT 0,
  field_hlc       jsonb NOT NULL DEFAULT '{}'::jsonb,
  deleted         boolean NOT NULL DEFAULT false,
  hlc             text NOT NULL,
  server_seq      bigint NOT NULL,
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX board_cards_user_seq ON board_cards(user_id, server_seq);
