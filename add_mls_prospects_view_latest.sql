-- Run this in Supabase > SQL Editor for the sellmyhomesforcash project.
-- THE authoritative, current definition of mls_prospects — includes everything
-- (starred, tag, lat, lng, postal_code, community_name, elementary_school,
-- middle_school, high_school, hoa_fee, mello_roos_annual). Safe to re-run any
-- time the view seems to be missing a column; it always rebuilds from scratch.

drop view if exists public.mls_prospects;
create view public.mls_prospects as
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
    count(*) as total_listings,
    count(*) filter (where status_normalized <> 'sold') as times_listed_without_selling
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
  first_ev.original_list_price,
  latest.off_market_date     as last_off_market_date,
  (current_date - latest.off_market_date) as days_since_off_market,
  counts.total_listings,
  counts.times_listed_without_selling,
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
join counts   using (group_key)
where latest.status_normalized in ('expired','canceled','withdrawn');
