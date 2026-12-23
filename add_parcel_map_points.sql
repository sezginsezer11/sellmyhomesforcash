-- ===== the Map view's own parcel list =====
--
-- One row per home, holding only what a pin needs: where it is, which list it
-- belongs to, and the handful of facts the filter bar asks about. Nothing here
-- is new information -- every column is already in public.mls_parcels_mapped.
-- It is stored because reading that view is expensive.
--
-- WHY A MATERIALIZED VIEW AND NOT THE VIEW ITSELF
--
-- mls_parcels_mapped is a stack of hash joins over the whole farm: the county
-- parcel list, the community polygons, the flags, the seller scores, and a
-- CTE that re-derives the RealScout archive list from 39,505 owner contacts.
-- Measured on 23 December against the live database, one full pass of it in
-- the four ZIPs is 3.56 seconds for 31,163 rows -- and the plan shows why a
-- LIMIT does not help: the joins are built before any row comes out, so page
-- two costs the same 3.5s as page one. PostgREST caps a request at 1,000 rows,
-- so a map that paged through the view would have asked for 32 pages at 3.5s
-- each. That is not a slow map, it is a map that never loads.
--
-- Stored, the same 31,163 points come back in about a tenth of that from one
-- sequential scan of a narrow table, and the browser gets them in a single
-- request.
--
-- THE PRICE is a moment when it is stale, like every other stored list here.
-- It is refreshed inside public.refresh_parcel_flags() -- redefined at the
-- bottom of this file -- so every upload route and every tool in tools/ that
-- already refreshes the flags refreshes this too, and there is no new call
-- site to forget. built_at rides along in the data so the Map view can say out
-- loud how old its pins are rather than quietly showing last week's.
--
-- Run this in the Supabase SQL editor after add_mls_parcels_mapped_view.sql,
-- add_parcel_flags.sql, add_parcel_seller_scores.sql, add_do_not_add_blocks.sql
-- and add_realscout_uploaded.sql -- it reads the columns all five add.

drop materialized view if exists public.parcel_map_points;

create materialized view public.parcel_map_points as
with uploaded as (
  -- One row per home ever handed to RealScout, however many addresses on it
  -- went up and in however many batches. The newest batch is what the pin
  -- says, because "when did this home last go up" is the question being asked.
  select
    apn,
    max(uploaded_on)                      as uploaded_on,
    (array_agg(batch order by uploaded_on desc nulls last))[1] as batch
  from public.realscout_uploaded
  where apn is not null and apn <> ''
  group by apn
)
select
  m.group_key,
  m.resolved_apn                                   as apn,
  m.address,
  left(coalesce(m.postal_code, ''), 5)             as zip,
  m.best_lat                                       as lat,
  m.best_lng                                       as lng,
  -- The community and area from Sez's My Maps boundaries, as everywhere else.
  -- The MLS's own community text is deliberately not here: see the community
  -- rule at the head of app/api/farm/route.js.
  m.map_community                                  as community,
  m.map_area                                       as area,
  m.map_tested                                     as map_tested,

  -- ---- which pin this home gets ----
  --
  -- One bucket per home, not a set, so the four switches on the map add up to
  -- the number of homes on it and turning one off cannot leave a pin behind
  -- under a colour it was not counted in. Read top down, most consequential
  -- first: a home someone opted out of is that before it is anything else,
  -- because the one thing the map must never do is show it as a home still
  -- free to upload.
  case
    when m.rs_archived or m.mc_unsubscribed or m.mc_bounced then 'optout'
    when u.apn is not null                                  then 'uploaded'
    when m.has_realscout                                    then 'realscout'
    else 'home'
  end                                              as status,

  u.uploaded_on                                    as uploaded_on,
  u.batch                                          as uploaded_batch,

  m.seller_score,
  m.scored_contacts,

  -- ---- the flags the filter bar and the pin card read ----
  coalesce(m.has_owner, false)                     as has_owner,
  coalesce(m.has_phone, false)                     as has_phone,
  coalesce(m.has_email, false)                     as has_email,
  -- A phone you may legally ring, which is not the same as having a phone:
  -- the Main Database separates them and the map's filter has to agree.
  coalesce(m.has_callable_phone, false)            as has_callable_phone,
  coalesce(m.has_realscout, false)                 as has_realscout,
  coalesce(m.has_realgeeks, false)                 as has_realgeeks,
  coalesce(m.has_mailchimp, false)                 as has_mailchimp,
  coalesce(m.has_mailchimp_open, false)            as has_mailchimp_open,
  coalesce(m.has_mailchimp_subscribed, false)      as has_mailchimp_subscribed,
  coalesce(m.has_realgeeks_subscribed, false)      as has_realgeeks_subscribed,
  coalesce(m.has_value_interest, false)            as has_value_interest,
  coalesce(m.failed_to_sell, false)                as failed_to_sell,
  coalesce(m.rs_archived, false)                   as rs_archived,
  coalesce(m.mc_unsubscribed, false)               as mc_unsubscribed,
  coalesce(m.mc_bounced, false)                    as mc_bounced,

  -- What NeverBounce said about the addresses on this home. Six separate
  -- facts, not one state: two owners can hold one good address and one dead
  -- one, and the filter asks "any address that came back X".
  coalesce(m.has_verified_email, false)            as nb_valid,
  coalesce(m.has_invalid_email, false)             as nb_invalid,
  coalesce(m.has_catchall_email, false)            as nb_catchall,
  coalesce(m.has_unknown_email, false)             as nb_unknown,
  coalesce(m.has_disposable_email, false)          as nb_disposable,
  coalesce(m.has_unchecked_email, false)           as nb_unchecked,

  -- The name on title, for the pin card and for finding a home by its owner.
  -- farm.v_mail_recipients is the same source the Parcels table reads, so the
  -- two can never name different owners for one home.
  r.owner_names,

  m.last_status,
  m.property_sub_type,
  m.beds_total,
  m.baths_total,
  m.living_area,
  m.year_built,
  m.last_close_date,
  m.last_close_price,
  m.last_off_market_date,
  -- Occupancy. Null is "not known", which is not the same as owner-occupied,
  -- so it is left null rather than coalesced to false.
  m.owner_lives_elsewhere,

  -- Fixed for the whole refresh: now() is the transaction's clock, not the
  -- row's. This is what lets the map say how old its pins are.
  now()                                            as built_at
from public.mls_parcels_mapped m
left join uploaded u             on u.apn = m.resolved_apn
left join farm.v_mail_recipients r on r.apn = m.resolved_apn
-- Sez's farm, and only it. Matched with like+% because postal codes arrive
-- carrying +4 suffixes, and filtered TO the four rather than excluding
-- anything by name -- 92886 (Yorba Linda) is out of scope and is the only
-- source of single-family fee data, so it skews anything it leaks into.
where m.postal_code like '92130%'
   or m.postal_code like '92067%'
   or m.postal_code like '92014%'
   or m.postal_code like '92091%';

-- Unique, so REFRESH ... CONCURRENTLY is available by hand while people are
-- working. group_key is the parcel list's own key and is unique by
-- construction; a home with no APN still has one.
create unique index parcel_map_points_key on public.parcel_map_points (group_key);

-- The pins are read as one whole set and filtered in the browser, so these
-- are for the narrowing the API can still do server-side (a single community,
-- a single ZIP) and for the "which homes have no coordinates" question, which
-- is asked on every load.
create index parcel_map_points_community on public.parcel_map_points (community);
create index parcel_map_points_zip       on public.parcel_map_points (zip);
create index parcel_map_points_status    on public.parcel_map_points (status);
create index parcel_map_points_nocoords  on public.parcel_map_points (address)
  where lat is null or lng is null;
create index parcel_map_points_apn       on public.parcel_map_points (apn);

analyze public.parcel_map_points;

-- Without this the Map view does not slow down, it fails: the API reads as
-- service_role. Nothing else is granted -- the anon key must never see owner
-- names.
revoke all on public.parcel_map_points from public, anon, authenticated;
grant select on public.parcel_map_points to service_role;

-- ===== rebuilding it =====

create or replace function public.refresh_parcel_map_points()
returns text
language plpgsql
security definer
set search_path to 'public', 'pg_catalog'
set statement_timeout to '300s'
as $$
declare started timestamptz := clock_timestamp();
begin
  refresh materialized view public.parcel_map_points;
  analyze public.parcel_map_points;
  return 'parcel_map_points refreshed in '
    || round(extract(epoch from clock_timestamp() - started)::numeric, 2) || 's';
end;
$$;

revoke all on function public.refresh_parcel_map_points() from public, anon, authenticated;
grant execute on function public.refresh_parcel_map_points() to service_role;

-- ===== keeping it current =====
--
-- Appended to refresh_parcel_flags(), after parcel_flags itself: the map
-- points are built from mls_parcels_mapped, which reads parcel_flags, so
-- rebuilding them first would store the flags as they were before the import.
--
-- In its own exception block, like parcel_phones and parcel_people, so a
-- failure here cannot cost the flags their refresh -- an import that worked
-- must not report failure because a map is a few seconds behind.
--
-- This is a copy of the body in add_parcel_people.sql with one block added.
-- If you change that one, change this one: whichever file is run last wins.
create or replace function public.refresh_parcel_flags()
returns text
language plpgsql
security definer
set search_path to 'public', 'pg_catalog'
set statement_timeout to '300s'
as $function$
declare
  started timestamptz := clock_timestamp();
  extra text := '';
begin
  refresh materialized view public.parcel_flags;
  analyze public.parcel_flags;

  begin
    refresh materialized view public.parcel_phones;
    analyze public.parcel_phones;
  exception when others then
    extra := extra || '; parcel_phones NOT refreshed: ' || sqlerrm;
  end;

  begin
    refresh materialized view public.parcel_people;
    analyze public.parcel_people;
  exception when others then
    extra := extra || '; parcel_people NOT refreshed: ' || sqlerrm;
  end;

  begin
    refresh materialized view public.parcel_map_points;
    analyze public.parcel_map_points;
  exception when others then
    extra := extra || '; parcel_map_points NOT refreshed: ' || sqlerrm;
  end;

  return 'parcel_flags, parcel_phones, parcel_people and parcel_map_points refreshed in '
    || round(extract(epoch from clock_timestamp() - started)::numeric, 2) || 's'
    || extra;
end;
$function$;

revoke execute on function public.refresh_parcel_flags() from public;
grant execute on function public.refresh_parcel_flags() to service_role;

-- Check: how many pins, how many homes the map cannot place, and when it was
-- last built.
--   select count(*) as homes,
--          count(*) filter (where lat is null or lng is null) as no_coords,
--          min(built_at) as built_at
--   from public.parcel_map_points;
