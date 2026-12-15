-- Run this in Supabase > SQL Editor for the sellmyhomesforcash project.
--
-- add_realscout_metrics.sql added the columns to the table and the sync has
-- filled them in, but the admin reads v_realscout_contacts and that view still
-- has the old column list. A view defined as "select c.*" does not follow its
-- table: Postgres expands the * once, when the view is created, and stores the
-- columns it found then.
--
-- "create or replace view" will not fix it on its own either. Replacing a view
-- may only ADD columns at the end -- it cannot change what an existing position
-- holds. The three new table columns land in the middle of the * expansion,
-- where has_match used to be, so Postgres reads it as renaming has_match to
-- metrics and refuses with 42P16. The view has to be dropped and written again.
--
-- Nothing is lost and nothing needs re-syncing: the counts are already in the
-- table. This only re-points the view at it.
--
-- has_match goes FIRST this time, deliberately. It is the one column the view
-- computes rather than reads, so with it at the front every column the table
-- gains from now on lands at the end of the view, where a plain "create or
-- replace" is allowed to put it -- and the next column added here will not
-- need a drop. Column order means nothing to the admin, which selects by name.

drop view if exists public.v_realscout_contacts;

create view public.v_realscout_contacts
with (security_invoker = true) as
select
  exists (
    select 1 from public.lead_parcel_matches m
    where m.source = 'realscout' and m.lead_id = c.id
  ) as has_match,
  c.*
from public.realscout_contacts c;

-- A dropped view takes its grants with it, so this is not optional.
grant select on public.v_realscout_contacts to service_role;

-- Check: 2607 contacts, 2144 with counts, 226 whose score moved in 30 days.
select
  count(*)                                              as contacts,
  count(*) filter (where metrics <> '{}'::jsonb)        as with_counts,
  count(*) filter (where (metrics->>'scout_score_change_30d')::numeric > 0) as moved_30d
from public.v_realscout_contacts;
