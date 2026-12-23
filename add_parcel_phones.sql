-- ===== finding a home by phone number =====
--
-- The Parcels search could find a home by address, by APN, by community and by
-- zip, but not by the number on the phone. Sez gets a call back from a mail
-- drop, has the number on the screen and nothing else, and wants the home.
--
-- Every phone is filed in a different place, so this gathers them into one
-- lookup keyed by APN:
--
--   farm.owner_contacts       73,348 numbers on 15,803 homes -- the homeowner
--                             database, filed against the home itself. This is
--                             all of it bar a rounding error.
--   realscout_contacts        1,725 contacts with a number, reached two ways:
--                             by the parcel their contact was matched to
--                             (lead_parcel_matches) and by the address on a
--                             home value alert. The second path matters --
--                             an alert names a home where no lead match does,
--                             which is how Murat Balci slipped through the
--                             upload list on 22 December.
--   realgeeks_leads           1,542 leads with a number, by lead match.
--
-- public.leads -- the sellmyhomesforcash form's own leads -- is NOT here. Its
-- 11 numbers have no parcel match of any kind to join on: the table holds a
-- typed address and nothing has ever resolved it to an APN. A phone search
-- will not find those 11 homes, and saying so is better than a join that
-- quietly matches on a street name.
--
-- One row per home per number. Stored rather than worked out per search for
-- the reason the rest of this ring is stored: the search is on a hot path that
-- was taking 3.4s in December and is now 257ms, and a 75,000-row regexp scan
-- on every keystroke would undo that.
drop materialized view if exists public.parcel_phones cascade;

create materialized view public.parcel_phones as
with raw as (
  -- The homeowner database: PropStream's "Phone 1".."Phone 5", already filed
  -- against the home by the import.
  select oc.apn, oc.value as raw, 'homeowner db'::text as source
    from farm.owner_contacts oc
   where oc.kind = 'phone'
     and coalesce(oc.value, '') <> ''

  union all

  -- RealScout, by the parcel its contact was matched to.
  select m.apn, p.raw, 'realscout'
    from public.lead_parcel_matches m
    join public.realscout_contacts c on c.id = m.lead_id
   cross join lateral (values (c.primary_mobile_phone), (c.additional_mobile_phone),
                              (c.additional_home_phone), (c.additional_work_phone)) as p(raw)
   where m.source = 'realscout'
     and coalesce(p.raw, '') <> ''

  union all

  -- RealScout again, by the address on a home value alert.
  select a.resolved_apn, p.raw, 'realscout'
    from public.realscout_home_value_alerts a
    join public.realscout_contacts c on c.id = a.contact_id
   cross join lateral (values (c.primary_mobile_phone), (c.additional_mobile_phone),
                              (c.additional_home_phone), (c.additional_work_phone)) as p(raw)
   where coalesce(a.resolved_apn, '') <> ''
     and coalesce(p.raw, '') <> ''

  union all

  -- Real Geeks, by the parcel its lead was matched to. Six columns, because a
  -- Real Geeks lead carries a second person's numbers as well as its own.
  select m.apn, p.raw, 'realgeeks'
    from public.lead_parcel_matches m
    join public.realgeeks_leads l on l.id = m.lead_id
   cross join lateral (values (l.phone), (l.alternate_phone), (l.office_phone),
                              (l.second_phone), (l.second_cell_phone),
                              (l.second_office_phone)) as p(raw)
   where m.source = 'realgeeks'
     and coalesce(p.raw, '') <> ''
),
norm as (
  select apn,
         regexp_replace(raw, '\D', '', 'g') as digits,
         source
    from raw
)
select apn,
       digits,
       -- The last ten digits, so "+1 (858) 792-1234", "1-858-792-1234" and
       -- "858.792.1234" are one number to search for. Every number in the
       -- homeowner database is already ten digits; it is the lead exports that
       -- arrive with a country code, and a handful with an extension.
       case when length(digits) >= 10 then right(digits, 10) else digits end as phone10,
       -- The local seven, for someone who writes down a number without the
       -- area code.
       case when length(digits) >= 7 then right(digits, 7) else digits end as phone7,
       array_agg(distinct source order by source) as sources
  from norm
 -- Below seven digits there is no number to find, only a fragment: one lead
 -- carries a three-digit value and matching on it would return the county.
 where length(digits) >= 7
 group by apn, digits;

-- Unique so the refresh can run concurrently and never block a search.
create unique index parcel_phones_apn_digits on public.parcel_phones (apn, digits);
-- text_pattern_ops so a typed prefix ("858792...") uses the index under this
-- database's collation; a plain btree would not.
create index parcel_phones_phone10 on public.parcel_phones (phone10 text_pattern_ops);
create index parcel_phones_phone7 on public.parcel_phones (phone7);
create index parcel_phones_apn on public.parcel_phones (apn);

analyze public.parcel_phones;

-- The view ring is read through PostgREST as service_role. A matview arrives
-- with no grants at all, and a missing grant here is not a slow search but a
-- failed one -- which is exactly how the Parcels search broke for eight
-- minutes on 22 December.
grant select on public.parcel_phones to service_role;

create or replace function public.refresh_parcel_phones()
returns void
language sql
security definer
set search_path to 'public'
as $$
  refresh materialized view concurrently public.parcel_phones;
$$;

revoke all on function public.refresh_parcel_phones() from public, anon, authenticated;
grant execute on function public.refresh_parcel_phones() to service_role;
