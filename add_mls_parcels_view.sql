-- Run this in Supabase > SQL Editor for the sellmyhomesforcash project.
-- ===== mls_parcels: one row per parcel, EVERY status =====
--
-- Why this exists alongside mls_prospects: that view ends with
--   where latest.status_normalized in ('expired','canceled','withdrawn')
-- because it is the prospecting list. The Main Database needs the whole parcel
-- universe — sold, active and pending included — so this is the same grouping
-- with no status filter.
--
-- One row per group_key (apn_normalized, or 'addr:'||address_key when an export
-- carried no APN), carrying the latest listing episode plus counts across all of
-- them. Safe to re-run; it rebuilds from scratch.

drop view if exists public.mls_parcels;
create view public.mls_parcels as
with scored as (
  select
    l.*,
    coalesce(l.close_date, l.off_market_date, l.listing_contract_date) as event_date
  from public.mls_listings l
),
ranked as (
  select
    s.*,
    row_number() over (
      partition by s.group_key
      order by
        s.event_date desc nulls last,
        case when s.status_normalized in ('sold','active','pending') then 0 else 1 end,
        s.id desc
    ) as rn_latest,
    row_number() over (
      partition by s.group_key
      order by s.event_date asc nulls last, s.id asc
    ) as rn_first
  from scored s
),
latest as (select * from ranked where rn_latest = 1),
first_ev as (
  select group_key, orig_list_price as original_list_price
  from ranked where rn_first = 1
),
counts as (
  select
    group_key,
    count(*)                                              as total_listings,
    count(*) filter (where status_normalized <> 'sold')   as times_listed_without_selling,
    count(*) filter (where status_normalized = 'sold')     as times_sold,
    max(close_date) filter (where status_normalized = 'sold') as last_close_date
  from public.mls_listings
  group by group_key
)
select
  latest.group_key,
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
join first_ev using (group_key)
join counts   using (group_key);

-- "Automatically expose new tables" is off in the Data API settings, so a new
-- view arrives with no grants at all and the API answers 42501 "permission
-- denied for view". Grant it to the server only: the admin page reads this
-- through /api/farm with the service role, and anon/authenticated must never
-- see parcel data.
grant select on public.mls_parcels to service_role;

-- Check: should be one row per parcel across every status
select
  count(*)                                           as parcels,
  count(*) filter (where apn_normalized is not null)  as with_apn,
  count(*) filter (where last_status = 'sold')        as last_sold,
  count(*) filter (where last_status in ('expired','canceled','withdrawn')) as last_off_market
from public.mls_parcels;
