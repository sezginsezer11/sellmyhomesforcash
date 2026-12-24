-- Applied as migration realscout_contact_daily on 2026-12-23.
--
-- One row per RealScout contact per day: how many alert emails they opened
-- and clicked that day.
--
-- WHY. RealScout gives opens and clicks only as running totals over a window,
-- and caps the window at 90 days. Stored as totals they cannot be added up --
-- the 30-day figure is inside the 60-day figure -- so no window longer than
-- 90 days can ever be answered from them. Captured a day at a time they can
-- be summed, and every window becomes true as the days build up.
--
-- FILLED BY the contact sync's fourth pass, which asks RealScout for
-- window_days=1 (that contact's last 24 hours) and writes it against today.
--
-- WHAT IT CANNOT DO:
--   * A day the sync did not run is absent; a sum across it is short.
--   * Two runs the same day overwrite rather than add, so the row is the last
--     24 hours as of captured_at and overlaps the day before a little.
--   * It starts empty. Nothing before the first captured_on is recoverable,
--     because RealScout serves no history.
create table if not exists public.realscout_contact_daily (
  contact_id text not null,
  captured_on date not null,
  alert_opens integer,
  alert_clicks integer,
  emails_received integer,
  window_days smallint not null default 1,
  captured_at timestamptz not null default now(),
  primary key (contact_id, captured_on)
);

create index if not exists realscout_contact_daily_day_idx
  on public.realscout_contact_daily (captured_on);

create or replace view public.realscout_daily_coverage as
select
  min(captured_on) as since,
  max(captured_on) as until,
  count(distinct captured_on) as days_captured,
  case when min(captured_on) is null then 0
       else (max(captured_on) - min(captured_on)) + 1 end as days_spanned
from public.realscout_contact_daily
where window_days = 1;

revoke all on public.realscout_contact_daily from anon, authenticated;
revoke all on public.realscout_daily_coverage from anon, authenticated;
grant select, insert, update on public.realscout_contact_daily to service_role;
grant select on public.realscout_daily_coverage to service_role;
