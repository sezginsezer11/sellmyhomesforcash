-- Run this in Supabase > SQL Editor for the sellmyhomesforcash project.
-- Run add_parcel_communities.sql, add_sangis_address_points.sql and
-- add_lead_parcel_matches.sql first. Safe to re-run: it rebuilds both objects.
-- ===== every home in the four ZIPs, listed or not =====
--
-- This is what the Main Database shows, and it is two objects rather than one:
--
--   mls_parcel_universe   a stored table, built from the county's address
--                         points. WHICH homes exist, and what each one's APN
--                         is. Expensive to work out and almost never changes.
--   mls_parcels_mapped    a plain view over it, joined to everything that DOES
--                         change -- flags, stars, tags, the map's names, which
--                         leads point at a parcel.
--
-- They were one view until a search started timing out. The view rebuilt the
-- whole county half from 35,654 address points on EVERY query: sorting them
-- one-per-parcel, excluding the ones the MLS already covers, then looking an
-- APN up per MLS row that had none. Measured between 1 and 9 seconds, against
-- a database that gives up at 8 -- so "0 parcels match / canceling statement
-- due to statement timeout" on an ordinary Sterling search.
--
-- Splitting it means that work happens when a file is uploaded, not when
-- someone searches. What is left per query is a handful of joins.
--
-- The two halves of the list:
--
--   the MLS half     one row per parcel that has ever appeared in an export,
--                    carrying its latest listing and its counts. 15,017 of
--                    them.
--   the county half  every other parcel San Diego County records an address
--                    for. No listing history, because there has never been
--                    one -- which is the point. These are the homes bought
--                    years ago and never sold again, exactly the people a
--                    long-held-owner mail campaign is looking for, and the
--                    MLS by definition cannot name them.
--
-- parcel_source says which half a row came from, so "never listed" is a fact
-- on the row rather than something inferred from an absent price.
--
-- Also attached here, for both halves:
--   resolved_apn   the APN, looked up from the county's address points when
--                  the MLS export carried none
--   map_community  the My Maps polygon the parcel's point falls in; null both
--                  when it was never tested and when it sits outside every
--                  polygon -- map_tested tells those apart
--   map_area       the My Maps layer that polygon belongs to
--   has_realscout  whether a lead of that source has been matched to this
--   has_realgeeks  parcel. A column rather than a list of APNs in a URL:
--                  1,321 of those is a 17 KB URL and the request fails.
--
-- The MLS's own community_name / subdivision / neighborhood / mls_area come
-- through unchanged. They are kept for searching and for the back end, and are
-- never shown as the community.

drop view if exists public.mls_parcels_mapped;
drop materialized view if exists public.mls_parcel_universe;

-- ===== 1. which homes exist, and what their APNs are =====

create materialized view public.mls_parcel_universe as

with mls_side as (
  select
    p.group_key,
    -- Some MLS exports carry no APN, so those rows key on 'addr:<address_key>'
    -- and cannot join to anything keyed by APN. The county's address points
    -- answer what the export did not.
    coalesce(p.apn_normalized, (
      select s.apn from public.sangis_address_points s
      where s.address_key = substring(p.group_key from 6) and s.apn is not null
      limit 1
    )) as resolved_apn
  from public.mls_parcels p
),

-- Every APN the MLS half already accounts for, INCLUDING the ones recovered
-- for exports that carried no APN of their own. Comparing against
-- mls_parcels.apn_normalized alone is not enough: a row keyed
-- 'addr:18240 avenida manantial 92067' has a null apn_normalized, so the
-- county would add its parcel a second time. That put 97 homes in the list
-- twice on the first run.
mls_apns as (
  select distinct resolved_apn from mls_side where resolved_apn is not null
),

-- One row per parcel the county knows, choosing a single address point to
-- stand for it: a condo building has many points on one APN, and the Main
-- Database wants one row per home, not one per mailbox.
--
-- Two kinds of county record are left out, because neither is a home anyone
-- can be written to:
--
--   house number 0   "0 VIA DORA", "0 PACIFIC HIGHLANDS RANCH PKWY" -- open
--                    space, roadway and vacant land the county holds an
--                    address record for. 1,308 of them.
--   indistinguishable  more than ten parcels sharing one address with no unit
--                    number to tell them apart. 1420 Ocean Ave is 1,550 of
--                    them: the Del Mar Beach Club, where every week-interval
--                    is its own APN. Listing those as 1,550 homes would be
--                    false, and they cannot be mailed separately anyway.
--                    20 addresses, 2,513 parcels.
--
-- Both rules are here rather than in the loader, so the underlying county data
-- stays whole and either can be relaxed by editing this file alone.
county_candidates as (
  select distinct on (s.apn) s.*
  from public.sangis_address_points s
  where s.apn is not null
    and s.address_line is not null
    and s.addr_number is not null
    and s.addr_number <> '0'
    and not exists (
      select 1 from mls_apns a where a.resolved_apn = s.apn
    )
  -- Lowest street number first, so the row that represents a building is a
  -- stable choice rather than whichever the planner happened to read first.
  order by s.apn, s.address_line, s.id
),

indistinguishable as (
  select address_line, zip
  from county_candidates
  group by address_line, zip
  having count(*) > 10 and count(addr_unit) = 0
)

-- The county half first, so the untyped nulls in the MLS half below take their
-- types from real columns. The MLS half keeps only what is expensive to work
-- out -- everything else about an MLS parcel is read live, further down, so a
-- star or a tag shows the moment it is set rather than waiting for a refresh.
select
  'county'::text as parcel_source,
  c.apn          as group_key,
  c.apn          as resolved_apn,
  -- The unit is a separate column in the county file, so a condo would
  -- otherwise read as the building's address with nothing to tell the homes
  -- apart.
  c.address_line || coalesce(' #' || c.addr_unit, '') as address,
  c.zip          as postal_code,
  c.lat,
  c.lng
from county_candidates c
where not exists (
  select 1 from indistinguishable i
  where i.address_line = c.address_line
    and i.zip is not distinct from c.zip
)

union all

select
  'mls'::text as parcel_source,
  m.group_key,
  m.resolved_apn,
  null, null, null, null
from mls_side m;

-- Unique, because one parcel is one row in each half: mls_parcels is already
-- one row per group_key, and the county half is one row per APN.
create unique index mls_parcel_universe_key
  on public.mls_parcel_universe (parcel_source, group_key);
create index mls_parcel_universe_apn
  on public.mls_parcel_universe (resolved_apn);

-- Autovacuum does not touch materialized views, so without this the planner
-- has NO statistics for this table at all -- not stale ones, none. It showed:
-- the first searches after this file was first run took 9 to 16 seconds and
-- timed out, and the same searches took under two once the planner had been
-- lucky enough to land on a good plan. Every rebuild below does it too.
analyze public.mls_parcel_universe;

-- ===== 2. the list itself, read live =====

create view public.mls_parcels_mapped
with (security_invoker = true) as

with everything as (
  select
    p.group_key,
    p.apn_normalized,
    -- Left join, not inner: a parcel from an export uploaded since the last
    -- refresh is still a parcel. It shows with whatever APN its own export
    -- carried until the universe is rebuilt.
    coalesce(p.apn_normalized, u.resolved_apn) as resolved_apn,
    'mls'::text            as parcel_source,
    p.flagged, p.starred, p.tag,
    p.last_id, p.last_mls_number,
    p.address, p.postal_code,
    p.community_name, p.subdivision, p.neighborhood, p.mls_area,
    p.property_sub_type,
    p.beds_total, p.baths_total, p.living_area, p.lot_size_sqft, p.year_built,
    p.last_status, p.last_list_price, p.last_current_price, p.last_close_price,
    p.original_list_price, p.last_off_market_date, p.days_since_off_market,
    p.total_listings, p.times_listed_without_selling, p.times_sold, p.last_close_date,
    p.lat, p.lng,
    p.elementary_school, p.middle_school, p.high_school,
    p.hoa_fee, p.hoa_fee_frequency, p.hoa_fee_2, p.hoa_fee_2_frequency,
    p.mello_roos_annual, p.hoa_mello_source_mls
  from public.mls_parcels p
  left join public.mls_parcel_universe u
    on u.parcel_source = 'mls' and u.group_key = p.group_key

  union all

  select
    c.group_key,
    c.resolved_apn as apn_normalized,
    c.resolved_apn,
    'county'::text as parcel_source,
    false as flagged, false as starred, null::text as tag,
    null::uuid as last_id, null::text as last_mls_number,
    c.address,
    c.postal_code,
    -- No MLS text for these, because there has never been an MLS record. The
    -- community comes from the map below, like every other row.
    null::text as community_name, null::text as subdivision,
    null::text as neighborhood, null::text as mls_area,
    null::text as property_sub_type,
    null::numeric as beds_total, null::numeric as baths_total,
    null::numeric as living_area, null::numeric as lot_size_sqft,
    null::integer as year_built,
    -- last_status stays null rather than inventing a word like 'never listed'.
    -- A status filter should simply not match these, and parcel_source is how
    -- the screen says what they are.
    null::text as last_status,
    null::numeric as last_list_price, null::numeric as last_current_price,
    null::numeric as last_close_price, null::numeric as original_list_price,
    null::date as last_off_market_date, null::integer as days_since_off_market,
    0 as total_listings, 0 as times_listed_without_selling, 0 as times_sold,
    null::date as last_close_date,
    c.lat, c.lng,
    null::text as elementary_school, null::text as middle_school, null::text as high_school,
    null::numeric as hoa_fee, null::text as hoa_fee_frequency,
    null::numeric as hoa_fee_2, null::text as hoa_fee_2_frequency,
    null::numeric as mello_roos_annual, null::text as hoa_mello_source_mls
  from public.mls_parcel_universe c
  where c.parcel_source = 'county'
)

select
  e.*,
  nullif(pc.community, '') as map_community,
  nullif(pc.area, '')      as map_area,
  (pc.apn is not null)     as map_tested,
  pc.coord_source          as map_coord_source,

  -- The best coordinate available: the county's address point where there is
  -- one (3.2 m from Google's at the median), otherwise the MLS geocode.
  coalesce(pc.lat, e.lat) as best_lat,
  coalesce(pc.lng, e.lng) as best_lng,

  -- Joined against the distinct APNs rather than asked as "exists" per row:
  -- the same answer, but one hash join instead of 63,000 index lookups.
  (rs.apn is not null) as has_realscout,
  (rg.apn is not null) as has_realgeeks
from everything e
left join public.parcel_communities pc on pc.apn = e.resolved_apn
left join (
  select distinct apn from public.lead_parcel_matches where source = 'realscout'
) rs on rs.apn = e.resolved_apn
left join (
  select distinct apn from public.lead_parcel_matches where source = 'realgeeks'
) rg on rg.apn = e.resolved_apn;

-- "Automatically expose new tables" is off, so a new view arrives with no
-- grants at all and the API answers 42501. Server only, as everywhere else.
grant select on public.mls_parcels_mapped to service_role;
grant select on public.mls_parcel_universe to service_role;

-- ===== 3. rebuilding it =====
--
-- Called by the app after an MLS upload, which is the only thing that adds
-- parcels. Not CONCURRENTLY: that cannot run inside a function, because a
-- function is always inside a transaction. So searches wait the few seconds a
-- rebuild takes -- which is the right trade for something that happens after
-- an upload rather than on a keystroke.
create or replace function public.refresh_parcel_universe()
returns text
language plpgsql
security definer
set search_path = public, pg_catalog
as $$
declare started timestamptz := clock_timestamp();
begin
  refresh materialized view public.mls_parcel_universe;
  -- A rebuild wipes the statistics with the rows. Without this, the first
  -- searches after an upload are the slow ones.
  analyze public.mls_parcel_universe;
  return 'refreshed in ' || round(extract(epoch from clock_timestamp() - started)::numeric, 2) || 's';
end;
$$;

revoke execute on function public.refresh_parcel_universe() from public;
grant execute on function public.refresh_parcel_universe() to service_role;

-- Check
select
  parcel_source,
  count(*)                                        as parcels,
  count(*) filter (where map_community is not null) as named_by_your_map,
  count(*) filter (where best_lat is not null)    as with_a_coordinate,
  count(*) filter (where has_realscout)           as with_a_realscout_contact,
  count(*) filter (where has_realgeeks)           as with_a_realgeeks_lead
from public.mls_parcels_mapped
where postal_code like '92130%'
   or postal_code like '92067%'
   or postal_code like '92014%'
   or postal_code like '92091%'
group by parcel_source;
