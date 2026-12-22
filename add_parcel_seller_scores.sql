-- Run this in Supabase > SQL Editor for the sellmyhomesforcash project.
-- Needs add_mls_parcels_mapped_view.sql to have been run first. Safe to
-- re-run: it only replaces the plain view and re-grants.
--
-- ===== the seller score, on the parcel row =====
--
-- public.parcel_seller_scores holds one row per scored parcel: an APN, a
-- score from 0 to 100, and how many contacts the score was worked out from.
-- 2,956 parcels have one; the other ~28,500 in the four ZIPs have none, and
-- none is not a zero -- a home nobody has scored is not a home that scored
-- badly. It stays null all the way to the screen, which shows a dash.
--
-- Attached here as a column rather than looked up per page, for the same
-- reason has_phone and has_realscout are columns: the Main Database filters,
-- counts, sorts and pages in the database. A score filter applied to the
-- hundred rows already fetched would filter the page and leave the match
-- count describing rows the filter never touched.
--
-- Joined on resolved_apn, not apn_normalized: an MLS export that shipped
-- without an APN keys on 'addr:<address_key>' and has its APN recovered from
-- the county's address points. Joining on the raw column would drop those
-- parcels' scores -- the same bug that left 11 of the 25 Sterling parcels
-- with no community.
--
-- One score row per APN (it is the primary key), so this join cannot
-- multiply a parcel into several rows.

-- "Automatically expose new tables" is off, so a table created from the
-- dashboard or by a script arrives with no select grant at all and the API
-- answers 42501 -- which reads on screen as "no parcel has a score". RLS is
-- on with no policies, which is right: nothing but the server should read
-- this, and service_role is not subject to RLS.
grant select on public.parcel_seller_scores to service_role;

-- No index is created here: apn is the table's primary key, so the unique
-- index behind it is already the one this join uses.

-- CREATE OR REPLACE, not DROP: the two score columns go on the end, which is
-- the one change Postgres will make to a view in place. Dropping it would
-- leave a window -- however short -- where the Main Database has no list to
-- read, and would take the grants with it.
--
-- Everything above the score columns is add_mls_parcels_mapped_view.sql's
-- definition, unchanged. That file carries the same join now, so re-running
-- it does not undo this.
create or replace view public.mls_parcels_mapped
with (security_invoker = true) as
select
  u.group_key, u.apn_normalized, u.resolved_apn, u.parcel_source,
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
  nullif(pc.community, '') as map_community,
  nullif(pc.area, '')      as map_area,
  (pc.apn is not null)     as map_tested,
  pc.coord_source          as map_coord_source,
  coalesce(pc.lat, u.lat) as best_lat,
  coalesce(pc.lng, u.lng) as best_lng,
  (rs.apn is not null) as has_realscout,
  (rg.apn is not null) as has_realgeeks,
  (fp.apn is not null) as in_homeowner_db,
  (po.apn is not null) as has_owner,
  (ph.apn is not null) as has_phone,
  (em.apn is not null) as has_email,
  (cp.apn is not null) as has_callable_phone,

  -- Null where nobody has scored the parcel. Never coalesced to 0.
  ss.seller_score,
  ss.scored_contacts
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
  select distinct apn from farm.owner_contacts where kind = 'phone' and apn is not null
) ph on ph.apn = u.resolved_apn
left join (
  select distinct apn from farm.owner_contacts where kind = 'email' and apn is not null
) em on em.apn = u.resolved_apn
left join (
  select distinct apn from farm.owner_contacts
  where kind = 'phone' and apn is not null and not dnc
) cp on cp.apn = u.resolved_apn
left join public.parcel_seller_scores ss on ss.apn = u.resolved_apn;

grant select on public.mls_parcels_mapped to service_role;

-- Check: how the four ZIPs fall into the bands the filter offers.
select
  case
    when seller_score is null then 'no score'
    when seller_score >= 90 then '90-100'
    else lpad((seller_score / 10 * 10)::text, 2, '0') || '-' || (seller_score / 10 * 10 + 9)::text
  end as band,
  count(*) as parcels
from public.mls_parcels_mapped
where postal_code like '92130%'
   or postal_code like '92067%'
   or postal_code like '92014%'
   or postal_code like '92091%'
group by 1
order by 1;
