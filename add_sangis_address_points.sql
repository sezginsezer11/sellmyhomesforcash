-- Run this in Supabase > SQL Editor for the sellmyhomesforcash project.
-- ===== SanGIS address points: the address -> APN lookup =====
--
-- Source: "Address Points to APN", City of San Diego open data (published by
-- SanGIS), https://data.sandiego.gov/datasets/gis-address-points-apn/
-- Licence: ODC Public Domain Dedication and Licence (PDDL). Refreshed weekly.
--
-- SITUS addresses only. It carries NO owner name and no mailing address:
-- California AB 1785 stops SanGIS publishing those anywhere publicly
-- accessible, which is why owner data still has to be bought.
--
-- Why this table earns its place:
--   * mls_listings only knows homes that have been listed. In these four ZIPs
--     SanGIS has ~19,400 parcels that have not, which is exactly the long-held
--     property a 7-years-owned mail campaign is looking for.
--   * It supplies coordinates for ~7,300 parcels that have none, with no
--     geocoding spend.
--   * Owner lists arrive keyed by street address, not APN. This is what turns
--     one into the other.
--
-- One row per ADDRESS POINT, not per parcel: a condo building has many address
-- points sharing one APN. Counting parcels means counting distinct apn.

create table if not exists public.sangis_address_points (
  id            bigint generated always as identity primary key,

  apn           text,          -- 10 digits as published, no punctuation
  parcel_id     text,

  -- The address as SanGIS breaks it up, kept in parts so a unit can be told
  -- from a street name rather than parsed back out of a joined string.
  addr_number   text,
  addr_frac     text,
  addr_pre_dir  text,
  addr_name     text,
  addr_post_dir text,
  addr_suffix   text,
  addr_unit     text,
  jurisdiction  text,          -- SD, CN, ES, DM ...
  zip           text,
  community     text,
  address_type  text,

  -- Assembled for display, and normalized for matching. address_key is built by
  -- the same lib/mls.js normalizeAddressKey() that fills
  -- mls_listings.address_key, so the two join directly. Change one and the
  -- other stops matching.
  address_line  text,
  address_key   text,

  -- Converted from the export's X_COORD / Y_COORD, which are State Plane
  -- California Zone 6 in US survey feet (EPSG:2230), not degrees. The
  -- conversion lives in tools/sangis_coords.cjs and was checked against the
  -- coordinates Google had already produced for 6,901 of the same parcels:
  -- 3.2 m apart at the median, 39 m at the 90th percentile. Rows the county
  -- recorded as 0/0 carry no coordinate at all and are left null here.
  lat           double precision,
  lng           double precision,

  loaded_at     timestamptz not null default now()
);

create index if not exists sangis_apn_idx         on public.sangis_address_points (apn);
create index if not exists sangis_address_key_idx on public.sangis_address_points (address_key);
create index if not exists sangis_zip_idx         on public.sangis_address_points (zip);
create index if not exists sangis_community_idx   on public.sangis_address_points (community);

-- "Automatically expose new tables" is off in the Data API settings, so a new
-- table arrives with no grants and the API answers 42501. The server reads this
-- with the service role; anon and authenticated get nothing, same as the rest.
alter table public.sangis_address_points enable row level security;
grant select, insert, update, delete on public.sangis_address_points to service_role;
grant usage, select on all sequences in schema public to service_role;

-- Check
select
  count(*)                              as address_points,
  count(distinct apn)                    as parcels,
  count(*) filter (where lat is not null) as with_coordinates,
  count(distinct zip)                     as zips
from public.sangis_address_points;
