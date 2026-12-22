-- Run this in Supabase > SQL Editor for the sellmyhomesforcash project.
-- Grants the server read access to the scores table. The column on the parcel
-- list comes from add_mls_parcels_mapped_view.sql; run that after this. Safe
-- to re-run.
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

-- The column itself comes from add_mls_parcels_mapped_view.sql, which is the
-- one place the view is defined. Re-run that file after this one.
--
-- It used to be redefined here as well, so that this file could stand alone.
-- Two copies of a sixty-line view is how the copies drift apart, and the
-- second one landed the day a third column was added -- so there is one
-- definition now, and this file does the one thing the other cannot: the
-- grant above, without which every score reads as blank.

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
