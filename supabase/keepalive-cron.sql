-- Operational runbook (NOT an auto-applied migration — pg_cron jobs live in the DB,
-- not in version-controlled migrations). Run ONCE in the Supabase SQL editor for
-- project kexp-player (ref jodgbwwnbrotuceanghk) AFTER restoring it from a pause.
--
-- WHY: the free tier pauses a project after ~7 days of inactivity. Our external
-- GitHub Actions ping (.github/workflows/keepalive.yml) hits a read-only RPC every
-- 3 days — and we proved across three pause cycles (2026-06, -08, -09) that Supabase
-- does NOT count that as activity: the pings went green every 3 days and the project
-- paused anyway, right on the 7-day mark.
--
-- The sister project d-tours (pucyvfwrosinnbgkremb, ShotgunDetour.com) has NEVER
-- paused on the same free tier. The reason: its digest feature runs an HOURLY pg_cron
-- job inside the database. That hourly internal DB write is the activity Supabase
-- honors. This runbook gives kexp-player the same heartbeat, minus any feature.
--
-- The GitHub Actions ping stays in place as the ALARM (it opens an issue within 3 days
-- if the project is ever down) — this cron is the actual PREVENTION.

-- 1) Enable pg_cron (idempotent; lives in the `extensions` schema on Supabase).
create extension if not exists pg_cron with schema extensions;

-- 2) A tiny heartbeat table the cron writes to. One row is kept; the write itself is
--    the point (real DB activity every hour), not the data.
create table if not exists public.keepalive_heartbeat (
  id        int primary key default 1,
  beat_at   timestamptz not null default now(),
  constraint keepalive_single_row check (id = 1)
);
-- Locked down: no anon/authenticated access. Only the cron (postgres) touches it.
alter table public.keepalive_heartbeat enable row level security;
revoke all on public.keepalive_heartbeat from anon, authenticated;

-- 3) Schedule an hourly write at :23 (off the :00 stampede). Upsert the single row so
--    the table never grows. cron.schedule is idempotent by jobname — re-running this
--    block just replaces the schedule.
select cron.schedule(
  'kexp-keepalive-heartbeat',
  '23 * * * *',
  $$insert into public.keepalive_heartbeat (id, beat_at) values (1, now())
    on conflict (id) do update set beat_at = excluded.beat_at$$
);

-- 4) VERIFY — expect one row: kexp-keepalive-heartbeat, schedule '23 * * * *', active.
select jobid, jobname, schedule, active, command
from cron.job
where jobname = 'kexp-keepalive-heartbeat';

-- After the first tick fires (top of the next :23), confirm the write landed:
--   select * from public.keepalive_heartbeat;

-- Rollback (remove the keepalive entirely):
--   select cron.unschedule('kexp-keepalive-heartbeat');
--   drop table if exists public.keepalive_heartbeat;
