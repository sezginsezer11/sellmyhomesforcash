-- Run this in Supabase > SQL Editor for the sellmyhomesforcash project.
-- Run add_lead_parcel_matches.sql first. Safe to re-run: it replaces the views.
-- ===== leads, carrying whether they matched a parcel =====
--
-- The lead lists offer "matched to a parcel" / "not matched". The first
-- attempt answered that by fetching every matched lead id and handing the
-- database the list, which works on a sample and fails on the real thing:
-- 1,379 matched RealScout contacts is a URL of roughly 50 KB, and no server
-- accepts that. Worse, filtering in the page process would have made the
-- MATCHED COUNT wrong, because the database would still be counting rows the
-- filter had not been applied to.
--
-- A column the database owns fixes all of it at once: it filters, counts,
-- sorts and pages like any other column.
--
-- Views rather than a stored column on each table, so there is nothing to keep
-- in step. Running the matcher again changes the answer immediately, and a
-- lead can never be marked matched while its match row has gone.

create or replace view public.v_realgeeks_leads
with (security_invoker = true) as
select
  l.*,
  exists (
    select 1 from public.lead_parcel_matches m
    where m.source = 'realgeeks' and m.lead_id = l.id
  ) as has_match
from public.realgeeks_leads l;

create or replace view public.v_realscout_contacts
with (security_invoker = true) as
select
  c.*,
  exists (
    select 1 from public.lead_parcel_matches m
    where m.source = 'realscout' and m.lead_id = c.id
  ) as has_match
from public.realscout_contacts c;

-- "Automatically expose new tables" is off, so a new view arrives with no
-- grants at all and the API answers 42501. Server only, as everywhere else.
grant select on public.v_realgeeks_leads    to service_role;
grant select on public.v_realscout_contacts to service_role;

-- Check
select
  (select count(*) from public.v_realgeeks_leads    where has_match) as realgeeks_matched,
  (select count(*) from public.v_realgeeks_leads)                    as realgeeks_total,
  (select count(*) from public.v_realscout_contacts where has_match) as realscout_matched,
  (select count(*) from public.v_realscout_contacts)                 as realscout_total;
