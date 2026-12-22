-- Run this in Supabase > SQL Editor for the sellmyhomesforcash project.
-- ===== one row per home on the Parcels tab (22 December) =====
--
-- WHAT WAS WRONG. Sez reported that "Has a RealScout contact" and "Not in
-- RealScout" returned the same parcels: with four communities and 92130 the
-- two choices gave 149 and 123, and 6658 Elegante Way, 6723 Kenmar Way and
-- 6735 Kenmar Way showed up under both. Those three are exactly the three
-- homes in the opening Sterling view that the Main Database held TWICE.
--
-- A listing is grouped by its APN, or by 'addr:'||address_key when the export
-- it came in carried no APN -- and that key is decided per listing, at upload
-- time. One home whose exports disagreed about whether they carried an APN
-- therefore ended up under two group_keys and counted as two parcels: 109
-- homes, each copy holding half the home's history. On top of that, two more
-- homes were doubled because normalizeApn kept characters the rest of the
-- system strips, so "2652303400*" stood beside 2652303400.
--
-- A home in the list twice is a home that can be on both sides of a yes/no
-- filter -- the two rows agree only while parcel_flags is in step with the APN
-- each one resolves to -- and that is the bug. It also put 63 homes on both
-- sides of "Listing that didn't sell", showed the wrong last sale for 103 of
-- them, double-counted every total, and sent the home twice in a mail drop.
--
-- THE FIX is in the three files below: the key is decided once per home, in
-- public.mls_listings_keyed, and everything groups by that. Nothing stored in
-- mls_listings changes, so no listing history is rewritten.
--
-- HOW TO RUN IT. The three files cannot simply be run back to back, because
-- their objects depend on each other in a ring: mls_parcels_mapped reads
-- parcel_flags, parcel_flags is built from mls_parcel_universe, and the
-- universe is built from mls_parcels. add_mls_parcels_mapped_view.sql drops
-- parcel_flags at the top and then creates a view that needs it, so run the
-- pieces in this order:
--
--   1. add_mls_parcels_view.sql          mls_listings_keyed + mls_parcels
--   2. add_mls_parcels_mapped_view.sql   stop after mls_parcel_universe and
--                                        its indexes (the create view
--                                        public.mls_parcels_mapped at the
--                                        bottom will fail until step 3)
--   3. add_parcel_flags.sql              parcel_flags
--   4. add_mls_parcels_mapped_view.sql   the rest: mls_parcels_mapped, the
--                                        grants and the refresh functions
--
-- Then run the one-time data fix below, which has already been applied to the
-- live database and is kept here as the record of what it did.

-- ===== one-time: saved lists =====
--
-- mls_list_items stores a group_key per saved home. Seven of 210 held an
-- 'addr:' key for a home that now keys by its APN, so those homes would have
-- silently dropped out of three saved lists ("Iqbal" and two shared
-- selections). Six are re-pointed at the same home; the seventh -- 6472
-- Meadowbrush Circle, which was in its list under BOTH keys -- loses the
-- duplicate and stays in the list under its APN.
--
-- Safe to re-run: with the views above in place it matches nothing.

update public.mls_list_items i
set group_key = m.new_key
from (
  select s.id, s.list_id, s.new_key
  from (
    select i2.id, i2.list_id,
           (select min(k.parcel_key) from public.mls_listings_keyed k
             where k.group_key = i2.group_key) as new_key
    from public.mls_list_items i2
    left join public.mls_parcel_universe u on u.group_key = i2.group_key
    where u.group_key is null
  ) s
  where s.new_key is not null
    and not exists (
      select 1 from public.mls_list_items j
      where j.list_id = s.list_id and j.group_key = s.new_key
    )
) m
where i.id = m.id;

delete from public.mls_list_items i
where not exists (
    select 1 from public.mls_parcel_universe u where u.group_key = i.group_key
  )
  and exists (
    select 1 from public.mls_list_items j
    where j.list_id = i.list_id
      and j.group_key = (select min(k.parcel_key) from public.mls_listings_keyed k
                          where k.group_key = i.group_key)
  );

-- ===== checks: all four must read 0 =====
select
  (select count(*) from (
     select resolved_apn from public.mls_parcel_universe
     where resolved_apn is not null
     group by resolved_apn having count(*) > 1) t)          as homes_listed_twice,
  (select count(*) from public.mls_list_items i
     left join public.mls_parcel_universe u on u.group_key = i.group_key
     where u.group_key is null)                             as orphaned_list_items,
  (select count(*) from public.mls_parcel_universe
     where resolved_apn ~ '[^0-9]')                         as apns_with_punctuation,
  -- The two halves of each yes/no filter have to add up to every parcel and
  -- never share one. They can only fail to if a flag is null, which under
  -- three-valued logic falls out of both halves -- so this is the thing to
  -- count. The view coalesces all three, and this says so out loud.
  (select count(*) from public.mls_parcels_mapped
     where has_realscout is null or has_realgeeks is null
        or has_mailchimp is null)                           as null_list_flags;

-- Known and deliberately NOT fixed here: 716 MLS parcels carry an APN that is
-- all digits but not ten of them -- 266200050 for what is almost certainly
-- 2662000500. They join to nothing in the county or owner tables, so they show
-- no community and no owner. Guessing the missing digit would be inventing
-- data; they need either a re-export or a decision from Sez.


-- =====================================================================
-- 22 December, later the same day: the wrong-length APNs, after all
-- =====================================================================
--
-- The note above says these are left alone. Sez decided otherwise: match them
-- by address and file them under the full APN where the address is the same.
-- Done in mls_listings_keyed, so again nothing stored is rewritten.
--
-- The rule is in add_mls_parcels_view.sql. What it comes to in this data, for
-- the 391 wrong-length APNs inside the farm:
--
--   231  filed under the full APN       (the address is known, lands on exactly
--                                        one APN, and the digits line up)
--   160  left exactly as they were      (no address the county or the owner
--                                        table knows, more than one APN at that
--                                        address, or digits that disagree)
--
-- 66 of the 231 gained a community and an owner they had never had. The rest
-- resolved to an APN the county has no record of, which is a real answer: the
-- key is right now even where there is nothing yet to join to.
--
-- 146 parcels disappeared from the list, which is the point: each was a second
-- copy of a home that already had a row under its proper APN.
--
-- The 426 wrong-length APNs in 92886 are Yorba Linda, outside the farm and
-- outside San Diego County's address points. Nothing here touches them.
--
-- WATCH OUT when re-running the chain: dropping mls_parcel_universe and
-- parcel_flags drops their GRANTS with them, and mls_parcels_mapped is
-- security_invoker, so the API answers 42501 "permission denied for
-- materialized view mls_parcel_universe" until every one is granted again.
-- The page looked broken for a few minutes on 22 December for exactly this.
-- Then: notify pgrst, 'reload schema';
--
--   grant select on public.mls_listings_keyed        to service_role;
--   grant select on public.mls_parcels               to service_role;
--   grant select on public.mls_parcel_universe       to service_role;
--   grant select on public.parcel_flags              to service_role;
--   grant select on public.mls_parcels_mapped        to service_role;
--   grant select on public.realscout_blocked_parcels to service_role;
--   grant select on public.mailchimp_blocked_parcels to service_role;
--   notify pgrst, 'reload schema';

-- Check, after the re-key: every APN is ten digits or absent, and nothing is
-- doubled or orphaned. All five must read 0.
select
  (select count(*) from (
     select resolved_apn from public.mls_parcel_universe
     where resolved_apn is not null
     group by resolved_apn having count(*) > 1) t)          as homes_listed_twice,
  (select count(*) from public.mls_list_items i
     left join public.mls_parcel_universe u on u.group_key = i.group_key
     where u.group_key is null)                             as orphaned_list_items,
  (select count(*) from public.mls_parcel_universe
     where resolved_apn ~ '[^0-9]')                         as apns_with_punctuation,
  (select count(*) from public.mls_parcel_universe
     where resolved_apn is not null and length(resolved_apn) <> 10) as apns_wrong_length,
  (select count(*) from public.mls_parcels_mapped
     where has_realscout is null or has_realgeeks is null or has_mailchimp is null
        or rs_archived is null or mc_unsubscribed is null)  as null_list_flags;
