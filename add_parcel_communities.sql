-- Run this in Supabase > SQL Editor for the sellmyhomesforcash project.
-- ===== The community and area for a parcel, from Sez's own map =====
--
-- THE RULE this table exists to enforce: the community and area for an address
-- come from Sez's Google My Maps boundaries, and from nothing else. The MLS
-- ships its own community / subdivision / neighborhood / mls_area text on every
-- listing. That text is kept (it is still in mls_listings, and raw title
-- exports keep theirs in farm.import_rows) but it is NEVER shown as the
-- community and never written into farm.properties.community. One listing of a
-- home can call it "CARMEL VALLEY" and the next "Other (OTHR)"; the map says
-- which of the 175 polygons the address actually sits in.
--
--   community  = the name of the My Maps polygon the parcel's point falls in
--   area       = the My Maps layer that polygon belongs to (Pacific Highlands
--                Ranch, Torrey Hills, Del Mar Mesa, Torrey Highlands, Carmel
--                Country Highlands, Rancho Pacifica, North of Del Mar Heights
--                Road, South of Del Mar Heights Road)
--
-- Keyed by APN, not by listing, so a home that has never been listed is tagged
-- too -- that is most of the farm, and all of the long-held property a
-- seven-years-owned mailing is after.
--
-- Filled by tools/match_parcel_communities.cjs, which takes each parcel's
-- coordinate (SanGIS address point first, the MLS geocode second) and tests it
-- against public.community_boundaries. Re-runnable: re-uploading the map and
-- re-running the matcher is how a boundary change reaches every parcel.

create table if not exists public.parcel_communities (
  apn           text primary key,

  -- '' (empty, not null) means "tested, no polygon contains it" -- the same
  -- convention mls_listings.community_name uses, so an untested parcel can be
  -- told from one that genuinely sits outside every boundary.
  community     text,
  area          text,

  -- Which point was tested, so a surprising answer can be traced back.
  lat           double precision,
  lng           double precision,
  coord_source  text check (coord_source in ('sangis', 'mls')),

  matched_at    timestamptz not null default now()
);

create index if not exists parcel_communities_community_idx on public.parcel_communities (community);
create index if not exists parcel_communities_area_idx      on public.parcel_communities (area);

-- "Automatically expose new tables" is off in the Data API settings, so a new
-- table arrives with no grants and the API answers 42501. The server reads this
-- with the service role; anon and authenticated get nothing.
alter table public.parcel_communities enable row level security;
grant select, insert, update, delete on public.parcel_communities to service_role;

-- Check
select
  count(*)                                        as parcels_tested,
  count(*) filter (where community <> '')         as in_a_community,
  count(*) filter (where community =  '')         as outside_every_boundary,
  count(distinct community) filter (where community <> '') as communities,
  count(distinct area)      filter (where area is not null and area <> '') as areas
from public.parcel_communities;
