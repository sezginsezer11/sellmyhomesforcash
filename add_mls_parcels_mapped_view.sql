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
drop materialized view if exists public.mls_parcel_universe;

-- ===== 1. one row per home, and the facts that only change on upload =====

create materialized view public.mls_parcel_universe as

with mls_side as (
  select
    p.*,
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

-- Unique, because one parcel is one row in each half: mls_parcels is already
-- one row per group_key, and the county half is one row per APN.
create unique index mls_parcel_universe_key
  on public.mls_parcel_universe (parcel_source, group_key);
create index mls_parcel_universe_apn   on public.mls_parcel_universe (resolved_apn);
create index mls_parcel_universe_zip   on public.mls_parcel_universe (postal_code);
create index mls_parcel_universe_addr  on public.mls_parcel_universe (address);

-- Autovacuum does not touch materialized views, so without this the planner
-- has NO statistics for this table at all -- not stale ones, none. It showed:
-- the first searches after this file was first run took 9 to 16 seconds and
-- timed out, and the same searches took under two once the planner had been
-- lucky enough to land on a good plan. Every rebuild below does it too.
analyze public.mls_parcel_universe;

-- ===== 2. the list itself, read live =====

create view public.mls_parcels_mapped
with (security_invoker = true) as
select
  u.group_key, u.apn_normalized, u.resolved_apn, u.parcel_source,

  -- Yours, and read live: a star has to show the moment it is clicked, not
  -- after the next upload. One primary-key lookup against the listing the
  -- parcel's last_id names, not the window function that found it.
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
  -- Counted from today, so it cannot be stored: a stored one would be a day
  -- out by tomorrow morning.
  (current_date - u.last_off_market_date) as days_since_off_market,
  u.total_listings, u.times_listed_without_selling, u.times_sold, u.last_close_date,
  u.lat, u.lng,
  u.elementary_school, u.middle_school, u.high_school,
  u.hoa_fee, u.hoa_fee_frequency, u.hoa_fee_2, u.hoa_fee_2_frequency,
  u.mello_roos_annual, u.hoa_mello_source_mls,

  nullif(pc.community, '') as map_community,
  nullif(pc.area, '')      as map_area,
  (pc.apn is not null)     as map_tested,
  pc.coord_source          as map_coord_source,

  -- The best coordinate available: the county's address point where there is
  -- one (3.2 m from Google's at the median), otherwise the MLS geocode.
  coalesce(pc.lat, u.lat) as best_lat,
  coalesce(pc.lng, u.lng) as best_lng,

  -- Joined against the distinct APNs rather than asked as "exists" per row:
  -- the same answer, but one hash join instead of an index lookup per row.
  (rs.apn is not null) as has_realscout,
  (rg.apn is not null) as has_realgeeks,

  -- What the homeowner database knows about this parcel. Columns rather than
  -- something worked out over the fetched page, so a search for "homes I can
  -- email" is filtered, counted, sorted and paged by the database -- page-side
  -- filtering would have left the match count describing unfiltered rows.
  (fp.apn is not null) as in_homeowner_db,
  (po.apn is not null) as has_owner,
  -- One grouped pass over the owner contacts answers all four questions below.
  -- These were three separate "select distinct apn where kind = ..." joins, so
  -- adding the email styles would have been a fourth scan of the same 98,197
  -- rows; folded together it is one. dnc is NOT NULL, so bool_or(... and not
  -- dnc) is exactly the old "where not dnc" -- checked against the previous
  -- definition, which agreed on every flag for all 31,911 parcels.
  coalesce(oc.has_phone, false) as has_phone,
  coalesce(oc.has_email, false) as has_email,
  -- A number nobody is allowed to call is not a number you can call. 44,381 of
  -- the first owner file's phone numbers came marked Public DNC.
  coalesce(oc.has_callable_phone, false) as has_callable_phone,

  -- How likely this owner is to sell, scored elsewhere and stored per APN.
  -- Null where nobody has scored the parcel -- which is most of them, and is
  -- not the same thing as a score of zero.
  ss.seller_score,
  ss.scored_contacts,

  -- Already on the email list. Any status counts as membership; the status
  -- itself is on parcel_mailchimp_members for anything that needs to tell an
  -- unsubscribe from a live subscriber.
  (mc.apn is not null) as has_mailchimp,

  -- Tried to sell since buying, and failed. Both halves of the comparison come
  -- out of one pass over the listing episodes: the last purchase, and the last
  -- failed exit. If the last failure is more recent than the last purchase,
  -- the owner on title now is the one who could not sell.
  --
  -- A parcel with failures and no recorded sale at all counts too: the MLS
  -- has no purchase for it, so the attempt is the only thing known, and it
  -- belongs to whoever owns it.
  (ep.last_failed is not null
     and (ep.bought_on is null or ep.last_failed > ep.bought_on)) as failed_to_sell,

  -- Asked what the home is worth. A different question from "is a lead
  -- attached to this parcel": plenty of contacts are attached because they
  -- bought through you, and never asked about value since.
  (vi.apn is not null) as has_value_interest,

  -- What sort of mailbox the owner writes from. A set, not one value: a home
  -- can have two owners on two providers, or one person who also gave a work
  -- address. Null where no address is on file -- which is not the same as a
  -- parcel whose only address is unrecognised, since that one reads
  -- {company}.
  oc.email_kinds,

  -- Read at least one email, rather than merely being on the list. The
  -- segment comes out of Mailchimp -- nothing here records a campaign open --
  -- and is joined through the same member mapping "In Mailchimp" uses, so the
  -- 6,416 rows that matched on a member's address bring their parcels with
  -- them. All three export statuses count: someone who opened and later
  -- unsubscribed still read one.
  (op.apn is not null) as has_mailchimp_open,

  -- Still on the list, rather than merely once on it. has_mailchimp counts
  -- unsubscribed and cleaned members too, because having been on the list is
  -- a fact about the household either way and an unsubscribe is worth seeing;
  -- this is the column that answers "may I still write to them".
  --
  -- Parcel-level, like every flag here, which has one consequence worth
  -- knowing: on a home with two members, this and has_mailchimp_open can be
  -- true for two DIFFERENT people -- grandma subscribed and never reading,
  -- her son unsubscribed but opening. 38 of the 2,520 homes that satisfy both
  -- are like that. A per-person answer would need its own column; this one
  -- composes with the rest of the dropdown, which a conjunction-specific
  -- column would not.
  (sub.apn is not null) as has_mailchimp_subscribed
from public.mls_parcel_universe u
left join public.mls_listings l on l.id = u.last_id
left join public.parcel_communities pc on pc.apn = u.resolved_apn
left join (
  select distinct apn from public.lead_parcel_matches where source = 'realscout'
) rs on rs.apn = u.resolved_apn
left join (
  select distinct apn from public.lead_parcel_matches where source = 'realgeeks'
) rg on rg.apn = u.resolved_apn
left join (select apn from farm.properties) fp on fp.apn = u.resolved_apn
left join (select distinct apn from farm.property_owners) po on po.apn = u.resolved_apn
left join (
  select
    apn,
    bool_or(kind = 'phone')             as has_phone,
    bool_or(kind = 'email')             as has_email,
    bool_or(kind = 'phone' and not dnc) as has_callable_phone,
    array_agg(distinct style) filter (where style is not null) as email_kinds
  from (
    -- Which provider runs each address. A join against the domain list rather
    -- than a function holding it: as a function this was 2.9 s per search,
    -- because the 150-domain CASE ran once for every contact row. Same answer
    -- -- verified identical on all 34,129 addresses -- in 297 ms.
    --
    -- The patterns are here rather than in the table because they are rules,
    -- not names: a yahoo.ca nobody has seen yet should still read as Yahoo.
    -- Everything unmatched is a company domain, which is the only way to
    -- answer "a work address" without a list of every employer; a consumer
    -- provider that is missing from the table lands there too, so a domain
    -- that is plainly an ISP is a row in email_domain_styles, not a change
    -- here.
    select
      c.apn, c.kind, c.dnc,
      case
        when c.kind <> 'email' then null
        when d.dom is null then null
        when d.dom like '%.edu' or d.dom like '%.edu.%' then 'edu'
        when ds.style is not null then ds.style
        when d.dom like 'yahoo.%' then 'yahoo'
        when d.dom like 'hotmail.%' then 'hotmail'
        when d.dom like 'outlook.%' or d.dom like 'live.%' then 'microsoft'
        when d.dom like 'cox.%' then 'cox'
        when d.dom like '%.rr.com' then 'spectrum'
        else 'company'
      end as style
    from farm.owner_contacts c
    left join lateral (
      select lower(nullif(split_part(c.value, '@', 2), '')) as dom
    ) d on true
    left join public.email_domain_styles ds on ds.domain = d.dom
    where c.apn is not null
  ) classified
  group by apn
) oc on oc.apn = u.resolved_apn
left join public.parcel_seller_scores ss on ss.apn = u.resolved_apn
left join (
  select distinct apn from public.parcel_mailchimp_members
) mc on mc.apn = u.resolved_apn
-- One grouped pass over every episode, not two. Written first as two
-- subqueries -- the last purchase, and the failed exits -- it scanned
-- mls_listings twice and hash-joined the results, and that pair was by far
-- the largest node in the plan. Folded into one aggregate with FILTER it
-- returns the identical 2,161 parcels (checked against the two-subquery
-- version row for row) from a single scan. Steady-state searches measure
-- 400-900 ms either way; this is the version that does not scan the sold
-- episodes a second time, against a database that gives up at eight seconds.
left join (
  select distinct m.apn
  from public.parcel_mailchimp_members m
  join public.mailchimp_opener_members o on o.member_leid = m.member_leid
) op on op.apn = u.resolved_apn
left join (
  select distinct apn
  from public.parcel_mailchimp_members
  where status = 'subscribed'
) sub on sub.apn = u.resolved_apn
left join (
  select
    group_key,
    max(close_date) filter (where status_normalized = 'sold') as bought_on,
    max(off_market_date) filter (
      where status_normalized in ('expired','canceled','withdrawn')
    ) as last_failed
  from public.mls_listings
  group by group_key
) ep on ep.group_key = u.group_key
-- Joined on group_key rather than the APN, because a listing episode is keyed
-- by group_key. The county half of the universe keys on its APN and matches
-- nothing here, which is the right answer: a home the MLS has never seen has
-- never failed to sell on it either.
left join (
  select distinct m.apn
  from public.lead_parcel_matches m
  join public.realscout_activity a on a.contact_id = m.lead_id
  where m.source = 'realscout' and a.action = 'home_report_view'
  union
  select distinct m.apn
  from public.lead_parcel_matches m
  join public.realgeeks_leads g on g.id = m.lead_id
  where m.source = 'realgeeks' and g.last_valuation_at is not null
) vi on vi.apn = u.resolved_apn;

-- "Automatically expose new tables" is off, so a new view arrives with no
-- grants at all and the API answers 42501. Server only, as everywhere else.
grant select on public.mls_parcels_mapped to service_role;
grant select on public.mls_parcel_universe to service_role;
-- The scores table is read through the view above, and security_invoker means
-- the reader needs its own grant. Without this the API answers 42501, which
-- reads on screen as "no parcel has a score".
grant select on public.parcel_seller_scores to service_role;
grant select on public.parcel_mailchimp_members to service_role;
grant select on public.email_domain_styles to service_role;
grant select on public.mailchimp_opener_members to service_role;

-- ===== 3. rebuilding it =====
--
-- Called by the app after an MLS upload, which is the only thing that adds
-- parcels or changes a listing's facts. Owner imports and lead matching do
-- NOT need it: those are read live above.
--
-- Not CONCURRENTLY: that cannot run inside a function, because a function is
-- always inside a transaction. So searches wait the few seconds a rebuild
-- takes -- the right trade for something that happens after an upload rather
-- than on a keystroke.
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
  count(*) filter (where has_mailchimp_subscribed and not has_mailchimp) as subscribed_but_not_member
from public.mls_parcels_mapped
where postal_code like '92130%'
   or postal_code like '92067%'
   or postal_code like '92014%'
   or postal_code like '92091%'
group by parcel_source;
