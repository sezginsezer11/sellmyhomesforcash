-- Run this in Supabase > SQL Editor for the sellmyhomesforcash project.
-- Run add_parcel_communities.sql, add_sangis_address_points.sql and
-- add_lead_parcel_matches.sql first. Safe to re-run: it rebuilds the view.
-- ===== every home in the four ZIPs, listed or not =====
--
-- This view is what the Main Database shows. It has two halves:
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
-- Before this, 791 of the 1,509 parcels a lead matched could not be shown at
-- all: the lead pointed at a real home that the parcel list did not contain.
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

create view public.mls_parcels_mapped
with (security_invoker = true) as

with mls_side as (
  select
    p.group_key,
    p.apn_normalized,
    -- Some MLS exports carry no APN, so those rows key on 'addr:<address_key>'
    -- and cannot join to anything keyed by APN. The county's address points
    -- answer what the export did not.
    coalesce(p.apn_normalized, (
      select s.apn from public.sangis_address_points s
      where s.address_key = substring(p.group_key from 6) and s.apn is not null
      limit 1
    )) as resolved_apn,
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
),

county_only as (
  select
    c.apn   as group_key,
    c.apn   as apn_normalized,
    c.apn   as resolved_apn,
    'county'::text as parcel_source,
    false as flagged, false as starred, null::text as tag,
    null::uuid as last_id, null::text as last_mls_number,
    -- The unit is a separate column in the county file, so a condo would
    -- otherwise read as the building's address with nothing to tell the homes
    -- apart.
    c.address_line || coalesce(' #' || c.addr_unit, '') as address,
    c.zip          as postal_code,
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
  from county_candidates c
  where not exists (
    select 1 from indistinguishable i
    where i.address_line = c.address_line
      and i.zip is not distinct from c.zip
  )
),

everything as (
  select * from mls_side
  union all
  select * from county_only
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

  exists (
    select 1 from public.lead_parcel_matches lm
    where lm.apn = e.resolved_apn and lm.source = 'realscout'
  ) as has_realscout,
  exists (
    select 1 from public.lead_parcel_matches lm
    where lm.apn = e.resolved_apn and lm.source = 'realgeeks'
  ) as has_realgeeks
from everything e
left join public.parcel_communities pc on pc.apn = e.resolved_apn;

-- "Automatically expose new tables" is off, so a new view arrives with no
-- grants at all and the API answers 42501. Server only, as everywhere else.
grant select on public.mls_parcels_mapped to service_role;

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
