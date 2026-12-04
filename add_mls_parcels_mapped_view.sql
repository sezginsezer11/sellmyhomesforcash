-- Run this in Supabase > SQL Editor for the sellmyhomesforcash project.
-- Run add_parcel_communities.sql and add_lead_parcel_matches.sql first.
-- Safe to re-run: it rebuilds the view.
-- ===== mls_parcels, with the community and area from Sez's map attached =====
--
-- Without this view the Main Database has to read parcel_communities for each
-- page separately, which means the Community and Area columns cannot be sorted
-- or filtered -- the database would be ordering by a column it cannot see. That
-- left the community FILTER reading mls_parcels.community_name (what the MLS
-- tagged, listing by listing) while the community COLUMN showed the map. They
-- disagree on 3,025 parcels, which is exactly the confusion the community rule
-- exists to prevent.
--
-- So the join lives here, in one place, and everything downstream filters and
-- sorts on map_community / map_area.
--
--   map_community  the My Maps polygon the parcel's point falls in; NULL both
--                  when the parcel was never tested and when it sits outside
--                  every polygon -- map_tested tells those apart. Null rather
--                  than '' so "sort by Community" doesn't open with thousands
--                  of empty strings ahead of the As.
--   map_area       the My Maps layer that polygon belongs to
--   map_tested     true once the parcel has been tested against the map
--   resolved_apn   the parcel's APN, looked up from the county's address
--                  points when the MLS export carried none
--
-- The MLS's own community_name / subdivision / neighborhood / mls_area come
-- through unchanged. They are kept for searching and for the back end, and are
-- never shown as the community.

-- Dropped and recreated rather than "create or replace": replace can only add
-- columns at the END of a view, so inserting resolved_apn ahead of
-- map_community fails with 42P16. Nothing depends on this view except the farm
-- API, which reads it by name, so dropping costs nothing but the grant below.
drop view if exists public.mls_parcels_mapped;

create view public.mls_parcels_mapped
with (security_invoker = true) as
select
  p.*,

  -- Some MLS exports carry no APN, so those rows key on 'addr:<address_key>'
  -- and can't join to anything keyed by APN -- which silently cost them their
  -- community (25 parcels tagged Sterling by the MLS, 11 of them APN-less and
  -- therefore unmatched). The county's address points answer what the export
  -- didn't. Looked up laterally, limit 1: one address key can carry several
  -- address points, and joining them plainly would multiply the parcel row.
  coalesce(p.apn_normalized, sa.apn) as resolved_apn,

  nullif(pc.community, '') as map_community,
  nullif(pc.area, '')      as map_area,
  (pc.apn is not null)     as map_tested,
  pc.coord_source          as map_coord_source,

  -- The best coordinate available: the county's address point where there is
  -- one (3.2 m from Google's at the median), otherwise the MLS geocode.
  coalesce(pc.lat, p.lat) as best_lat,
  coalesce(pc.lng, p.lng) as best_lng,

  -- Whether a lead points at this parcel, answered by the database rather
  -- than by handing it a list of APNs. The list was the first attempt and it
  -- does not survive contact with real data: 1,321 matched parcels makes a
  -- URL of about 17 KB, and the request simply fails. A boolean the database
  -- can also sort and count on costs nothing by comparison.
  exists (
    select 1 from public.lead_parcel_matches lm
    where lm.apn = coalesce(p.apn_normalized, sa.apn) and lm.source = 'realscout'
  ) as has_realscout,
  exists (
    select 1 from public.lead_parcel_matches lm
    where lm.apn = coalesce(p.apn_normalized, sa.apn) and lm.source = 'realgeeks'
  ) as has_realgeeks
from public.mls_parcels p
left join lateral (
  select s.apn
  from public.sangis_address_points s
  where p.apn_normalized is null
    and s.address_key = substring(p.group_key from 6)   -- strip the 'addr:' prefix
    and s.apn is not null
  limit 1
) sa on true
left join public.parcel_communities pc
  on pc.apn = coalesce(p.apn_normalized, sa.apn);

-- "Automatically expose new tables" is off, so a new view arrives with no
-- grants at all and the API answers 42501. Server only, as everywhere else.
grant select on public.mls_parcels_mapped to service_role;

-- Check
select
  count(*)                                       as parcels,
  count(*) filter (where map_community is not null) as named_by_your_map,
  count(*) filter (where map_tested and map_community is null) as outside_every_boundary,
  count(*) filter (where not map_tested)         as not_tested,
  count(*) filter (where apn_normalized is null and resolved_apn is not null) as apn_recovered,
  count(*) filter (where best_lat is not null)   as with_a_coordinate,
  count(*) filter (where has_realscout)          as with_a_realscout_contact,
  count(*) filter (where has_realgeeks)          as with_a_realgeeks_lead
from public.mls_parcels_mapped
where postal_code like '92130%'
   or postal_code like '92067%'
   or postal_code like '92014%'
   or postal_code like '92091%';
