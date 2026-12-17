-- Run this in Supabase > SQL Editor for the sellmyhomesforcash project.
--
-- Tags of Sez's own, kept apart from RealScout's.
--
-- The contact sync writes `tags` straight from RealScout on every run --
-- tags: c.tags || [] -- so a tag added here would last until the next sync and
-- then quietly vanish. Anything Sez decides about a contact therefore needs a
-- column RealScout never writes, which is what local_tags is.
--
-- The admin treats the two together: a contact's tags are the union of both
-- columns, so a local tag can be picked, counted and filtered exactly like a
-- RealScout one. Only the writing is separate.

alter table public.realscout_contacts
  add column if not exists local_tags jsonb not null default '[]'::jsonb;

-- Containment (?) is what the filter asks, and that is what a gin index answers.
create index if not exists realscout_contacts_local_tags_idx
  on public.realscout_contacts using gin (local_tags);

-- The view is "select has_match, c.*", and Postgres expanded that * once, when
-- the view was created -- it does not follow the table. Re-running the same
-- definition re-expands it. has_match was deliberately put first so a new
-- column lands at the END of the view, which is the one change a plain
-- "create or replace" is allowed to make. No drop needed, so the grants stay.
create or replace view public.v_realscout_contacts
with (security_invoker = true) as
select
  exists (
    select 1 from public.lead_parcel_matches m
    where m.source = 'realscout' and m.lead_id = c.id
  ) as has_match,
  c.*
from public.realscout_contacts c;

-- Check: local_tags present on the table and on the view, every row '[]'.
select
  (select count(*) from information_schema.columns
     where table_name = 'realscout_contacts' and column_name = 'local_tags') as on_table,
  (select count(*) from information_schema.columns
     where table_name = 'v_realscout_contacts' and column_name = 'local_tags') as on_view,
  (select count(*) from public.realscout_contacts where local_tags = '[]'::jsonb) as empty_rows;
