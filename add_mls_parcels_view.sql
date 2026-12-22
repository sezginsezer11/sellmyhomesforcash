-- Run this in Supabase > SQL Editor for the sellmyhomesforcash project.
-- ===== mls_parcels: one row per parcel, EVERY status =====
--
-- Why this exists alongside mls_prospects: that view ends with
--   where latest.status_normalized in ('expired','canceled','withdrawn')
-- because it is the prospecting list. The Main Database needs the whole parcel
-- universe — sold, active and pending included — so this is the same grouping
-- with no status filter.
--
-- ONE ROW PER HOME, not one per group_key. Those are not the same thing, and
-- the difference is what this file was changed on 22 December to fix.
--
-- A listing is grouped by apn_normalized, or by 'addr:'||address_key when the
-- export it arrived in carried no APN (lib/mls.js, groupKeyFor). Both keys are
-- assigned per LISTING, at upload time -- so when one export of a home carried
-- its APN and another did not, that one home ends up under two group_keys and
-- is counted as two parcels. 109 homes were in the Main Database twice because
-- of it, each copy holding half the home's listing history: 6658 Elegante Way
-- showed its 2017 sale under 'addr:6658 elegante way 92130' and its 2021 sale
-- under '3052635300', and both rows were on screen.
--
-- What that broke, in the order it was noticed:
--   * The lead filters. A yes/no question answered twice for the same home,
--     once per row -- and the two rows only agree while parcel_flags is in
--     step with the APN each row resolves to. Refreshed while an 'addr:' row
--     had no APN yet, the flag reads false on that row and true on the other,
--     and the same house is in both "Has a RealScout contact" and "Not in
--     RealScout". That is the bug Sez reported.
--   * "Listing that didn't sell", which is derived per group_key: 63 of the
--     109 homes answered yes on one row and no on the other.
--   * Last sale, price, status and off-market date: 103 of the 109 disagreed
--     between their two rows, so one of the two was always out of date.
--   * Every count, every page and every mailing export, which carried the
--     home twice.
--
-- The fix is to decide the key ONCE PER HOME rather than once per listing:
-- public.mls_listings_keyed below resolves each listing's APN -- from the
-- listing itself, or from the county's address points when the export had
-- none -- and everything downstream groups by that. Nothing stored changes;
-- mls_listings keeps the group_key it was imported with, so no history is
-- rewritten and this file stays safe to re-run.

-- ===== the key a listing is grouped by =====
--
-- parcel_key is what identifies the HOME: the listing's own APN, else the APN
-- the county's address points give for its address, else the address key it
-- came in under. parcel_apn is the same answer with the last fallback left
-- out, so a home the county cannot place reads as "no APN" rather than as an
-- APN-shaped address key.
--
-- min(apn), not the `limit 1` this lookup used to be: 4 of the 207 address
-- keys the county can resolve sit on more than one APN, and an unordered
-- `limit 1` let the planner pick a different one between refreshes -- which
-- would move a home between parcels with no import to explain it.
--
-- The SanGIS lateral is guarded on there being no usable APN, so it runs for
-- the 440 listings that need it and not the other 32,055.
--
-- DIGITS ONLY, which is the second half of "one row per home". lib/mls.js
-- normalizeApn() strips '-', '.' and spaces and keeps everything else, while
-- lib/farm/resolve-apn.js apnKey() -- what the page, the owner tables and
-- parcel_communities all key on -- strips every non-digit. So an export that
-- wrote "2652303400*" (the MLS marks a multi-parcel sale that way) became its
-- own parcel next to plain 2652303400, with the same owner, the same community
-- and the same place in a mailing export. 2 homes were in the list twice for
-- this reason on top of the 109 above: 6685 Lago Lindo and 1515 San Dieguito
-- Drive. Stripping here can only merge two APNs that differ by punctuation,
-- which is exactly the pair that should never have been two.
--
-- It does NOT invent a fix for the other way an APN can be wrong: 716 MLS
-- parcels carry an APN that is all digits but not ten of them (266200050 for
-- what is almost certainly 2662000500). Those join to nothing in the county or
-- owner tables, and guessing the missing digit would be making data up. They
-- are left alone and reported.

drop view if exists public.mls_parcels;
drop view if exists public.mls_listings_keyed;

create view public.mls_listings_keyed
with (security_invoker = true) as
select
  l.*,
  coalesce(ap.apn, sg.apn, l.group_key) as parcel_key,
  coalesce(ap.apn, sg.apn)              as parcel_apn
from public.mls_listings l
left join lateral (
  select nullif(regexp_replace(coalesce(l.apn_normalized, ''), '[^0-9]', '', 'g'), '') as apn
) ap on true
left join lateral (
  select min(s.apn) as apn
  from public.sangis_address_points s
  where ap.apn is null
    and s.address_key = l.address_key
    and s.apn is not null
) sg on true;

grant select on public.mls_listings_keyed to service_role;

create view public.mls_parcels as
with scored as (
  select
    l.*,
    coalesce(l.close_date, l.off_market_date, l.listing_contract_date) as event_date
  from public.mls_listings_keyed l
),
ranked as (
  select
    s.*,
    row_number() over (
      partition by s.parcel_key
      order by
        s.event_date desc nulls last,
        case when s.status_normalized in ('sold','active','pending') then 0 else 1 end,
        s.id desc
    ) as rn_latest,
    row_number() over (
      partition by s.parcel_key
      order by s.event_date asc nulls last, s.id asc
    ) as rn_first
  from scored s
),
latest as (select * from ranked where rn_latest = 1),
first_ev as (
  select parcel_key, orig_list_price as original_list_price
  from ranked where rn_first = 1
),
counts as (
  -- Counted over the keyed view, so a home whose episodes arrived under two
  -- different group_keys is counted once, across all of them.
  select
    parcel_key,
    count(*)                                              as total_listings,
    count(*) filter (where status_normalized <> 'sold')   as times_listed_without_selling,
    count(*) filter (where status_normalized = 'sold')     as times_sold,
    max(close_date) filter (where status_normalized = 'sold') as last_close_date
  from public.mls_listings_keyed
  group by parcel_key
)
select
  -- The home's key, which is the APN wherever one is known. Callers that
  -- stored a group_key before this change -- mls_list_items is the only one --
  -- are re-pointed by fix_parcel_one_row_per_home.sql.
  latest.parcel_key as group_key,
  -- The APN this home resolves to, worked out once here instead of again in
  -- mls_parcel_universe. Null only for a home neither the MLS nor the county
  -- can place.
  latest.parcel_apn as resolved_apn,
  latest.apn_normalized,
  latest.flagged,
  latest.id                  as last_id,
  latest.mls_number          as last_mls_number,
  latest.starred,
  latest.tag,
  latest.address,
  latest.postal_code,
  latest.community_name,
  latest.subdivision,
  latest.neighborhood,
  latest.mls_area,
  latest.property_sub_type,
  latest.beds_total,
  latest.baths_total,
  latest.living_area,
  latest.lot_size_sqft,
  latest.year_built,
  latest.status_normalized   as last_status,
  latest.orig_list_price     as last_list_price,
  latest.current_price       as last_current_price,
  latest.close_price         as last_close_price,
  first_ev.original_list_price,
  latest.off_market_date     as last_off_market_date,
  (current_date - latest.off_market_date) as days_since_off_market,
  counts.total_listings,
  counts.times_listed_without_selling,
  counts.times_sold,
  counts.last_close_date,
  latest.lat,
  latest.lng,
  latest.elementary_school,
  latest.middle_school,
  latest.high_school,
  latest.hoa_fee,
  latest.hoa_fee_frequency,
  latest.hoa_fee_2,
  latest.hoa_fee_2_frequency,
  latest.mello_roos_annual,
  latest.hoa_mello_source_mls
from latest
join first_ev using (parcel_key)
join counts   using (parcel_key);

-- "Automatically expose new tables" is off in the Data API settings, so a new
-- view arrives with no grants at all and the API answers 42501 "permission
-- denied for view". Grant it to the server only: the admin page reads this
-- through /api/farm with the service role, and anon/authenticated must never
-- see parcel data.
grant select on public.mls_parcels to service_role;

-- Check: one row per HOME across every status. homes_listed_twice must be 0 --
-- it was 109 before the keyed view above.
select
  count(*)                                           as parcels,
  count(distinct resolved_apn)                        as distinct_apns,
  (select count(*) from (
     select resolved_apn from public.mls_parcels
     where resolved_apn is not null
     group by resolved_apn having count(*) > 1) t)    as homes_listed_twice,
  count(*) filter (where apn_normalized is not null)  as with_apn,
  count(*) filter (where last_status = 'sold')        as last_sold,
  count(*) filter (where last_status in ('expired','canceled','withdrawn')) as last_off_market
from public.mls_parcels;
