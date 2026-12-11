-- Safe to run many times (everything is IF NOT EXISTS).
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE IF NOT EXISTS rooms (
  id            text PRIMARY KEY,               -- e.g. 4W-143
  building      text NOT NULL,                  -- e.g. 4W
  building_name text NOT NULL,                  -- e.g. 4th Wing
  floor         text NOT NULL,                  -- G, 2, 3, 4, 5, 6
  description   text NOT NULL DEFAULT '',
  unavailable   boolean NOT NULL DEFAULT false,
  sort          int NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS departments (name text PRIMARY KEY);
CREATE TABLE IF NOT EXISTS cc_emails (email text PRIMARY KEY, name text NOT NULL);
CREATE TABLE IF NOT EXISTS admins (
  id            serial PRIMARY KEY,
  email         text UNIQUE NOT NULL,
  password_hash text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
-- Requester accounts (sign up with a school email). Administrators stay in the "admins" table.
CREATE TABLE IF NOT EXISTS users (
  id            serial PRIMARY KEY,
  email         text UNIQUE NOT NULL,
  name          text NOT NULL,
  department    text NOT NULL DEFAULT '',
  password_hash text NOT NULL,
  verified      boolean NOT NULL DEFAULT false,
  code_hash     text,                       -- hash of the 6-digit email code (never the code itself)
  code_purpose  text,                       -- 'verify' or 'reset'
  code_expires  timestamptz,
  code_tries    int NOT NULL DEFAULT 0,
  code_sent_at  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_login    timestamptz
);

CREATE TABLE IF NOT EXISTS requests (
  id          text PRIMARY KEY,
  room_id     text NOT NULL,                    -- no foreign key: old requests keep the code if a room is removed
  date_from   date NOT NULL,
  date_to     date NOT NULL,
  days        jsonb NOT NULL,                   -- [{date,start,end}, ...] one entry per day
  who         text NOT NULL,
  contact     text NOT NULL,
  dept        text NOT NULL DEFAULT '',
  pax         int  NOT NULL DEFAULT 1,
  why         text NOT NULL,
  status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','cancelled')),
  reason      text,
  owner       text NOT NULL,                    -- random id from the requester's cookie
  cc          text[] NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now(),
  decided_at  timestamptz,
  decided_by  text,
  emailed_at  timestamptz
);
CREATE INDEX IF NOT EXISTS requests_room_idx ON requests (room_id, date_from, date_to);

-- One row per reserved day. The database itself refuses overlapping bookings,
-- even if two people press "send" at the same moment.
CREATE TABLE IF NOT EXISTS request_days (
  request_id text NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  room_id    text NOT NULL,
  day        date NOT NULL,
  start_min  int NOT NULL CHECK (start_min >= 0 AND start_min < 1440),
  end_min    int NOT NULL CHECK (end_min > start_min AND end_min <= 1440),
  active     boolean NOT NULL DEFAULT true,    -- true while the request is pending or approved
  CONSTRAINT no_double_booking
    EXCLUDE USING gist (room_id WITH =, day WITH =, int4range(start_min, end_min) WITH &&) WHERE (active)
);
