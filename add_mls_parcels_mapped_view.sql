-- Run this in Supabase > SQL Editor for the sellmyhomesforcash project.
-- Run add_parcel_communities.sql, add_sangis_address_points.sql and
-- add_lead_parcel_matches.sql first. Safe to re-run: it rebuilds both objects.
-- ===== every home in the four ZIPs, listed or not =====
--
-- This is what the Main Database shows, and it is two objects rather than one:
--
--   mls_parcel_universe   a stored table: one row per home, with everything
--                         about it that is expensive to work out and almost
--                         never changes on its own -- which homes exist, each
--                         one's APN, and the MLS facts of its latest listing.
--   mls_parcels_mapped    a plain view over it, joined to everything that DOES
--                         change between uploads -- your flags, stars and
--                         tags, the map's names, which leads point at a
--                         parcel, and whether you have the owner's phone
--                         number or email.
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
-- Storing only the county half was not enough: searches still took 1.6 to 4.1
-- seconds and the page runs several at once, so it kept timing out. The rest
-- of the time was public.mls_parcels, itself a view that re-derives every
-- parcel's latest listing with window functions over the whole listings table
-- on every query. That is stored here too now.
--
-- What stays live is what you change by clicking: a flag, a star, a tag. Those
-- are read from the one listing row the parcel's last_id points at, which is a
-- primary-key lookup rather than a window function over everything.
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
--   seller_score   the parcel's seller score, 0-100, and the number of
--   scored_contacts contacts it was worked out from. Null for a parcel nobody
--                  has scored -- not zero.
--   has_mailchimp  whether anyone in the Mailchimp audience matched this
--                  parcel, by owner email or by their own address.
--   failed_to_sell whether this home was listed and did not sell SINCE the
--                  owner bought it -- expired, canceled or withdrawn after the
--                  last recorded purchase. A listing that failed under the
--                  previous owner says nothing about this one, which is why
--                  times_listed_without_selling (every episode, ever) is a
--                  different and much blunter number.
--   has_value_interest  whether someone matched to this parcel has asked what
--                  it is worth: a RealScout home report view, or a Real Geeks
--                  valuation request.
--   has_mailchimp_open  whether anyone on this parcel has opened at least one
--                  Mailchimp email. Always a subset of has_mailchimp, since an
--                  opener is a member; see add_mailchimp_openers.sql.
--   has_mailchimp_subscribed  whether anyone on this parcel is still
--                  subscribed, as against unsubscribed or cleaned. Also a
--                  subset of has_mailchimp, which counts all three statuses.
--   email_kinds    which styles of email address the owner has, as a set:
--                  {gmail,company} for a home where one owner uses Gmail and
--                  another writes from work. Null where there is no address at
--                  all, so it is null exactly when has_email is false. The
--                  domain-to-provider list is public.email_domain_styles; see
--                  add_email_domain_styles.sql.
--
-- The MLS's own community_name / subdivision / neighborhood / mls_area come
-- through unchanged. They are kept for searching and for the back end, and are
-- never shown as the community.

drop view if exists public.mls_parcels_mapped;
-- parcel_flags reads the universe, so it goes first.
drop materialized view if exists public.parcel_flags;
drop materialized view if exists public.mls_parcel_universe;

-- ===== 1. one row per home, and the facts that only change on upload =====

create materialized view public.mls_parcel_universe as

with mls_side as (
  -- One row per HOME, because mls_parcels is now keyed by the home rather than
  -- by whichever group_key each listing arrived under -- see the note at the
  -- top of add_mls_parcels_view.sql. resolved_apn comes from there too: the
  -- APN lookup for exports that carried none used to be repeated here, against
  -- substring(group_key from 6), which only worked while the key still began
  -- 'addr:'. Doing it once, where the key is decided, is what stops one home
  -- being two parcels.
  select p.* from public.mls_parcels p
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

select
  'mls'::text as parcel_source,
  m.group_key,
  m.apn_normalized,
  m.resolved_apn,
  -- Which listing row the parcel's flag, star and tag are read from, live.
  m.last_id, m.last_mls_number,
  m.address, m.postal_code,
  m.community_name, m.subdivision, m.neighborhood, m.mls_area,
  m.property_sub_type,
  m.beds_total, m.baths_total, m.living_area, m.lot_size_sqft, m.year_built,
  m.last_status, m.last_list_price, m.last_current_price, m.last_close_price,
  m.original_list_price, m.last_off_market_date,
  m.total_listings, m.times_listed_without_selling, m.times_sold, m.last_close_date,
  m.lat, m.lng,
  m.elementary_school, m.middle_school, m.high_school,
  m.hoa_fee, m.hoa_fee_frequency, m.hoa_fee_2, m.hoa_fee_2_frequency,
  m.mello_roos_annual, m.hoa_mello_source_mls
from mls_side m

union all

select
  'county'::text as parcel_source,
  c.apn as group_key,
  c.apn as apn_normalized,
  c.apn as resolved_apn,
  null::uuid as last_id, null::text as last_mls_number,
  -- The unit is a separate column in the county file, so a condo would
  -- otherwise read as the building's address with nothing to tell the homes
  -- apart.
  c.address_line || coalesce(' #' || c.addr_unit, '') as address,
  c.zip as postal_code,
  -- No MLS text for these, because there has never been an MLS record. The
  -- community comes from the map, like every other row.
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
  null::date as last_off_market_date,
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
);

-- Unique, because one parcel is one row in each half: mls_parcels is one row
-- per home (keyed by its resolved APN wherever one is known), and the county
-- half is one row per APN.
create unique index mls_parcel_universe_key
  on public.mls_parcel_universe (parcel_source, group_key);
create index mls_parcel_universe_apn   on public.mls_parcel_universe (resolved_apn);
-- One row per HOME, enforced rather than hoped for. 109 homes were in this
-- list twice until 22 December, because the MLS half keyed some rows by APN
-- and some by address and nothing collapsed the pair once the address rows
-- had their APN recovered -- and a home counted twice is a home that can be
-- on both sides of a yes/no filter, in two places in a mailing export, and
-- showing last year's sale next to this year's. The key is decided once per
-- home now (add_mls_parcels_view.sql), so this index should never fire; if a
-- refresh ever fails on it, two rows are claiming one APN and the Main
-- Database is wrong in a way that is far worse left quiet than loud.
-- Partial, because the 173 homes neither the MLS nor the county can place
-- have no APN to be unique on.
create unique index mls_parcel_universe_one_row_per_home
  on public.mls_parcel_universe (resolved_apn)
  where resolved_apn is not null;
create index mls_parcel_universe_zip   on public.mls_parcel_universe (postal_code);
create index mls_parcel_universe_addr  on public.mls_parcel_universe (address);

-- Autovacuum does not touch materialized views, so without this the planner
-- has NO statistics for this table at all -- not stale ones, none. It showed:
-- the first searches after this file was first run took 9 to 16 seconds and
-- timed out, and the same searches took under two once the planner had been
-- lucky enough to land on a good plan. Every rebuild below does it too.
analyze public.mls_parcel_universe;

-- ===== 2. the list itself =====
--
-- Six joins now, not twelve. Run add_parcel_flags.sql before this one, and
-- add_do_not_add_blocks.sql too: both build things read here, and either one
-- missing makes this view fail to create.

create view public.mls_parcels_mapped
with (security_invoker = true) as
select
  u.group_key, u.apn_normalized, u.resolved_apn, u.parcel_source,

  -- Yours, and read live: a star has to show the moment it is clicked, not
  -- after the next rebuild.
  coalesce(l.flagged, false) as flagged,
  coalesce(l.starred, false) as starred,
  l.tag,

  u.last_id, u.last_mls_number,
  u.address, u.postal_code,
  u.community_name, u.subdivision, u.neighborhood, u.mls_area,
  u.property_sub_type,
  u.beds_total, u.baths_total, u.living_area, u.lot_size_sqft, u.year_built,
  u.last_status, u.last_list_price, u.last_current_price, u.last_close_price,
  u.original_list_price, u.last_off_market_date,
  (current_date - u.last_off_market_date) as days_since_off_market,
  u.total_listings, u.times_listed_without_selling, u.times_sold, u.last_close_date,
  u.lat, u.lng,
  u.elementary_school, u.middle_school, u.high_school,
  u.hoa_fee, u.hoa_fee_frequency, u.hoa_fee_2, u.hoa_fee_2_frequency,
  u.mello_roos_annual, u.hoa_mello_source_mls,

  -- Also live: Sez re-tests the community mapping and expects the new name on
  -- screen, not at the next import.
  nullif(pc.community, '') as map_community,
  nullif(pc.area, '')      as map_area,
  (pc.apn is not null)     as map_tested,
  pc.coord_source          as map_coord_source,
  coalesce(pc.lat, u.lat) as best_lat,
  coalesce(pc.lng, u.lng) as best_lng,

  -- The flags come from public.parcel_flags, built once per import rather
  -- than worked out on every search; see add_parcel_flags.sql for the plan
  -- that made that necessary. coalesce, not a bare read: if the universe has
  -- been rebuilt and the flags have not, a parcel added in between has no row
  -- here, and "no" is the honest answer rather than a null that would drop it
  -- out of both halves of a yes/no filter.
  coalesce(f.has_realscout, false)            as has_realscout,
  coalesce(f.has_realgeeks, false)            as has_realgeeks,
  coalesce(f.in_homeowner_db, false)          as in_homeowner_db,
  coalesce(f.has_owner, false)                as has_owner,
  coalesce(f.has_phone, false)                as has_phone,
  coalesce(f.has_email, false)                as has_email,
  coalesce(f.has_callable_phone, false)       as has_callable_phone,

  -- Live too: a primary-key lookup on 2,964 rows costs nothing, and a scoring
  -- run rewrites this table without touching anything else.
  ss.seller_score,
  ss.scored_contacts,

  coalesce(f.has_mailchimp, false)            as has_mailchimp,
  coalesce(f.failed_to_sell, false)           as failed_to_sell,
  coalesce(f.has_value_interest, false)       as has_value_interest,
  f.email_kinds,
  coalesce(f.has_mailchimp_open, false)       as has_mailchimp_open,
  coalesce(f.has_mailchimp_subscribed, false) as has_mailchimp_subscribed,
  coalesce(f.has_realgeeks_subscribed, false)  as has_realgeeks_subscribed,

  -- Three states, and the null is load-bearing: no owner on file is not the
  -- same answer as an owner who lives at the property. NOT coalesced, unlike
  -- every flag above it.
  f.owner_lives_elsewhere,

  -- The do-not-add blocks, read live rather than from parcel_flags on purpose
  -- -- see add_do_not_add_blocks.sql. Archiving a contact in RealScout has to
  -- bite on the next upload, not after the next flag rebuild: a block that
  -- waits for a refresh is a block that is quietly off while the refresh is
  -- late, and the whole point of it is a promise to someone who already said
  -- no. coalesce for the same reason as every flag above: a null would drop
  -- the parcel out of BOTH halves of its own yes/no filter.
  coalesce(rb.rs_archived, false)     as rs_archived,
  coalesce(mb.mc_unsubscribed, false) as mc_unsubscribed,
  coalesce(bb.mc_bounced, false)      as mc_bounced

from public.mls_parcel_universe u
left join public.mls_listings l on l.id = u.last_id
left join public.parcel_communities pc on pc.apn = u.resolved_apn
left join public.parcel_flags f on f.group_key = u.group_key
left join public.parcel_seller_scores ss on ss.apn = u.resolved_apn
left join public.realscout_blocked_parcels rb on rb.apn = u.resolved_apn
left join public.mailchimp_blocked_parcels mb on mb.apn = u.resolved_apn
left join public.mailchimp_bounced_parcels bb on bb.apn = u.resolved_apn;

-- "Automatically expose new tables" is off, so a new view arrives with no
-- grants at all and the API answers 42501. Server only, as everywhere else.
-- EVERY object this view reads, every time, and in the same transaction as the
-- rebuild above. Dropping a materialized view drops its grants with it, and
-- this view is security_invoker, so the reader needs a grant on each thing
-- underneath. Re-granting only the view itself is why the live page showed
-- "0 parcels match -- the server cannot read mls_parcels" for a few minutes on
-- 22 December: the universe had been recreated and nothing had given it back.
-- Postgres DDL is transactional, so wrapping a rebuild in begin/commit with the
-- grants inside means a reader sees the old view or the new one and never the
-- ungranted gap. The schema cache still has to be told afterwards.
grant select on public.mls_parcels_mapped        to service_role;
grant select on public.mls_parcel_universe       to service_role;
grant select on public.parcel_flags              to service_role;
grant select on public.mls_parcels               to service_role;
grant select on public.mls_listings_keyed        to service_role;
grant select on public.realscout_blocked_parcels to service_role;
grant select on public.mailchimp_blocked_parcels to service_role;
grant select on public.mailchimp_bounced_parcels to service_role;

-- PostgREST caches the schema, so a column added above is invisible to the API
-- -- and a query asking for it fails the whole search -- until it is told.
-- Outside a transaction: a NOTIFY inside one is not delivered until commit,
-- which is fine, but this file is also run piecemeal from the SQL editor.
notify pgrst, 'reload schema';
grant select on public.mls_parcel_universe to service_role;
-- The scores table is read through the view above, and security_invoker means
-- the reader needs its own grant. Without this the API answers 42501, which
-- reads on screen as "no parcel has a score".
grant select on public.parcel_seller_scores to service_role;
-- parcel_flags is granted in its own file; the tables it reads no longer need
-- a grant here, because nothing reads them through this view any more.
grant select on public.parcel_flags to service_role;

-- ===== 3. rebuilding it =====
--
-- Two things to rebuild, and they are not rebuilt by the same events.
--
--   mls_parcel_universe   which homes exist and what each one's APN is.
--                         Only an MLS upload changes it.
--   parcel_flags          which lists each home is on and what its owner's
--                         contacts look like. Changed by the homeowner
--                         import, lead matching, the RealScout and Real Geeks
--                         syncs, and both Mailchimp loaders.
--
-- So the flags have their own function, called far more often than the
-- universe, and the universe's function chains it: parcel_flags is built FROM
-- the universe, so a parcel added by an upload would otherwise have no flags
-- row and read as "no" for everything until the next unrelated import.
--
-- Not CONCURRENTLY: that cannot run inside a function, because a function is
-- always inside a transaction. So searches wait the few seconds a rebuild
-- takes -- the right trade for something that happens after an import rather
-- than on a keystroke. Both matviews carry a unique index, so CONCURRENTLY is
-- available by hand from the SQL editor if a rebuild ever has to happen while
-- people are working.
--
-- statement_timeout is raised for the duration of each function. This is not
-- a nicety: the API role's limit is 8 s, a cold flags rebuild measured 10.2 s
-- and a universe-plus-flags rebuild 11.3 s, and without this the refresh that
-- follows an upload is killed with 57014 and the page silently keeps serving
-- the previous import's answers. refreshParcelUniverse never threw, so this
-- had been failing quietly; it is also why the functions return their timing.
create or replace function public.refresh_parcel_flags()
returns text
language plpgsql
security definer
set search_path = public, pg_catalog
set statement_timeout = '300s'
as $$
declare started timestamptz := clock_timestamp();
begin
  refresh materialized view public.parcel_flags;
  analyze public.parcel_flags;
  return 'parcel_flags refreshed in '
    || round(extract(epoch from clock_timestamp() - started)::numeric, 2) || 's';
end;
$$;

create or replace function public.refresh_parcel_universe()
returns text
language plpgsql
security definer
set search_path = public, pg_catalog
set statement_timeout = '300s'
as $$
declare
  started timestamptz := clock_timestamp();
  flags   text;
begin
  refresh materialized view public.mls_parcel_universe;
  -- A rebuild wipes the statistics with the rows. Without this, the first
  -- searches after an upload are the slow ones.
  analyze public.mls_parcel_universe;
  flags := public.refresh_parcel_flags();
  return 'refreshed in '
    || round(extract(epoch from clock_timestamp() - started)::numeric, 2) || 's ('
    || flags || ')';
end;
$$;

revoke execute on function public.refresh_parcel_flags() from public;
grant execute on function public.refresh_parcel_flags() to service_role;
revoke execute on function public.refresh_parcel_universe() from public;
grant execute on function public.refresh_parcel_universe() to service_role;

-- Check
select
  parcel_source,
  count(*)                                        as parcels,
  count(*) filter (where map_community is not null) as named_by_your_map,
  count(*) filter (where has_owner)               as with_an_owner,
  count(*) filter (where has_phone)               as with_a_phone,
  count(*) filter (where has_callable_phone)      as with_a_callable_phone,
  count(*) filter (where has_email)               as with_an_email,
  count(*) filter (where has_realscout)           as with_a_realscout_contact,
  count(*) filter (where has_realgeeks)           as with_a_realgeeks_lead,
  count(*) filter (where seller_score is not null) as with_a_seller_score,
  count(*) filter (where has_mailchimp)           as in_mailchimp,
  count(*) filter (where failed_to_sell)          as failed_to_sell,
  count(*) filter (where has_value_interest)      as asked_what_it_is_worth,
  count(*) filter (where email_kinds is not null) as with_an_email_style,
  -- email_kinds must be filled exactly when has_email is true: 0, or the
  -- classification has dropped an address it should have placed.
  count(*) filter (where has_email <> (email_kinds is not null)) as email_style_disagrees,
  count(*) filter (where has_mailchimp_open) as opened_an_email,
  -- An opener is always a member of the audience: 0, or the join is wrong.
  count(*) filter (where has_mailchimp_open and not has_mailchimp) as opener_but_not_member,
  count(*) filter (where has_mailchimp_subscribed) as still_subscribed,
  count(*) filter (where has_mailchimp_subscribed and has_mailchimp_open) as subscribed_and_opened,
  -- Both are subsets of membership: 0, or a join is wrong.
  count(*) filter (where has_mailchimp_subscribed and not has_mailchimp) as subscribed_but_not_member,
  count(*) filter (where has_realgeeks_subscribed) as realgeeks_email_ok,
  count(*) filter (where has_realgeeks_subscribed and not has_realgeeks) as rg_email_ok_but_no_lead,
  count(*) filter (where owner_lives_elsewhere is true)  as non_owner_occupied,
  count(*) filter (where owner_lives_elsewhere is false) as owner_occupied,
  count(*) filter (where owner_lives_elsewhere is null)  as occupancy_not_known
from public.mls_parcels_mapped
where postal_code like '92130%'
   or postal_code like '92067%'
   or postal_code like '92014%'
   or postal_code like '92091%'
group by parcel_source;
