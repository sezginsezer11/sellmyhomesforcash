-- Run this in Supabase > SQL Editor for the sellmyhomesforcash project.
-- HOA dues and Mello-Roos (CFD) for each listing, imported from a Paragon
-- "Property Comparable Sales" export and matched to listings by parcel.
--
-- These are attributes of the PROPERTY, not of one listing episode, so the
-- figures are written to every episode sharing the parcel. hoa_mello_source_mls
-- records which listing the numbers were read from, so an old episode's dues
-- are never mistaken for what was advertised at the time.
--
-- Amounts are stored as plain numbers: hoa_fee / hoa_fee_2 in dollars at the
-- frequency named beside them (Paragon exports these as monthly), and
-- mello_roos_annual as the yearly CFD assessment. 0 means "no assessment",
-- which is different from NULL, "never imported".

alter table public.mls_listings add column if not exists hoa_fee              numeric;
alter table public.mls_listings add column if not exists hoa_fee_frequency    text;
alter table public.mls_listings add column if not exists hoa_fee_2            numeric;
alter table public.mls_listings add column if not exists hoa_fee_2_frequency  text;
alter table public.mls_listings add column if not exists mello_roos_annual    numeric;
alter table public.mls_listings add column if not exists hoa_mello_source_mls text;
alter table public.mls_listings add column if not exists hoa_mello_updated_at timestamptz;

create index if not exists mls_listings_hoa_fee_idx on public.mls_listings (hoa_fee);
create index if not exists mls_listings_mello_roos_idx on public.mls_listings (mello_roos_annual);
