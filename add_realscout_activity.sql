-- What RealScout's contacts have actually done, with dates.
--
-- GET /activity has been in the Agent API since October and returns listing
-- views, saves, ratings, comments, showing requests and report views, each
-- stamped and tied to a contact. That is the thing the CSV import of
-- on-screen counts was standing in for, so the counts can now be derived
-- here instead of typed in from an export.
--
-- The rows are kept raw rather than only as totals: a total answers one
-- question, and the next question ("who looked at a home value report twice
-- in November") needs the rows. Counts for the filter bar are rolled up from
-- these into realscout_contacts.metrics, where the existing window filters
-- already read them.

create table if not exists public.realscout_activity (
  id                text primary key,          -- RealScout's own activity id
  contact_id        text not null,
  action            text,                      -- view, save, rated, home_report_view, ...
  created_at        timestamptz,
  actionable_type   text,                      -- Property | HomeReport | MarketAlert | CmaReport
  actionable_id     text,
  address           text,
  city              text,
  state             text,
  zipcode           text,
  price             numeric,                   -- Property
  valuation         numeric,                   -- HomeReport
  rating            integer,
  view_count        integer,
  realscout_url     text,
  raw               jsonb not null default '{}',
  synced_at         timestamptz not null default now()
);

create index if not exists realscout_activity_contact_idx on public.realscout_activity (contact_id);
create index if not exists realscout_activity_when_idx    on public.realscout_activity (created_at desc);
create index if not exists realscout_activity_action_idx  on public.realscout_activity (action);
-- the filter that matters most: this contact, this kind, in this window
create index if not exists realscout_activity_rollup_idx
  on public.realscout_activity (contact_id, action, created_at desc);

alter table public.realscout_activity enable row level security;
grant select, insert, update, delete on public.realscout_activity to service_role;

-- How far the sync has read, so a run can pick up where the last one stopped
-- instead of walking a year of history every time.
create table if not exists public.realscout_activity_sync (
  id            integer primary key default 1,
  last_run_at   timestamptz,
  newest_seen   timestamptz,    -- newest created_at stored; the next run starts here
  rows_stored   bigint not null default 0,
  constraint realscout_activity_sync_single_row check (id = 1)
);
alter table public.realscout_activity_sync enable row level security;
grant select, insert, update on public.realscout_activity_sync to service_role;
insert into public.realscout_activity_sync (id) values (1) on conflict (id) do nothing;

-- Rolling the rows up into the counts the filter bar reads.
--
-- Done in the database rather than in the API route because it touches every
-- contact at once: pulling a year of activity into the function, counting it
-- there and writing 2,600 rows back is the kind of work that outruns a
-- serverless timeout, and this is one statement.
--
-- Activity keys are rewritten wholesale each run, so a contact who has gone
-- quiet loses last month's numbers instead of keeping them. Every other key
-- on metrics (the score changes the contact sync writes) is left alone.
create or replace function public.realscout_rollup_activity()
returns table (contacts_with_activity integer, contacts_cleared integer)
language plpgsql
security definer
set search_path = public
as $$
declare
  -- the published actions, so a stale key is told apart from someone else's
  stale_key constant text :=
    '^(active|view|save|unsave|hide|unhide|rated|comment|request_showing|'
    || 'open_house_view|home_report_view|market_alert_view|cma_view)_(30|60|90|180|365)d$';
  n_set integer := 0;
  n_cleared integer := 0;
begin
  with w(days) as (values (30),(60),(90),(180),(365)),
  tally as (
    select a.contact_id, a.action || '_' || w.days || 'd' as key, count(*)::numeric as n
      from realscout_activity a cross join w
     where a.action is not null
       and a.created_at >  now() - make_interval(days => w.days)
       and a.created_at <= now()
     group by 1, 2
    union all
    select a.contact_id, 'active_' || w.days || 'd', count(*)::numeric
      from realscout_activity a cross join w
     where a.created_at >  now() - make_interval(days => w.days)
       and a.created_at <= now()
     group by 1, 2
  ),
  rolled as (
    select contact_id, jsonb_object_agg(key, n) as counts
      from tally group by contact_id
  )
  update realscout_contacts c
     set metrics = coalesce((
           select jsonb_object_agg(e.key, e.value)
             from jsonb_each(coalesce(c.metrics, '{}'::jsonb)) e
            where e.key !~ stale_key
         ), '{}'::jsonb) || rolled.counts,
         metrics_synced_at = now()
    from rolled
   where rolled.contact_id = c.id;
  get diagnostics n_set = row_count;

  -- anyone who used to have counts and no longer does
  update realscout_contacts c
     set metrics = coalesce((
           select jsonb_object_agg(e.key, e.value)
             from jsonb_each(c.metrics) e
            where e.key !~ stale_key
         ), '{}'::jsonb)
   where c.metrics is not null
     and exists (select 1 from jsonb_each(c.metrics) e where e.key ~ stale_key)
     and not exists (
           select 1 from realscout_activity a
            where a.contact_id = c.id
              and a.created_at > now() - interval '365 days'
              and a.created_at <= now());
  get diagnostics n_cleared = row_count;

  return query select n_set, n_cleared;
end;
$$;

revoke all on function public.realscout_rollup_activity() from public;
grant execute on function public.realscout_rollup_activity() to service_role;
