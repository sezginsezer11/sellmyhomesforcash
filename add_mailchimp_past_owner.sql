-- ===== who is tied to a home, and whether they still live there =====
--
-- Applied 23 December 2026. Two gaps, found the day after the first match ran.
--
-- 1. The email match ran at 03:12 UTC on 22 December against
--    farm.owner_contacts. PropStream's 5,376 owner emails landed in that same
--    table at 19:45 -- sixteen hours too late to be seen. It also read only
--    that one table, when a RealScout contact, a Real Geeks lead and a
--    RealScout home value alert each tie an email to an APN as well.
--
-- 2. Nothing asked whether the person had sold the house. A member whose
--    Mailchimp address is 123 Main St is tied to 123 Main St -- including the
--    seller who moved out in 2024 and never updated it.
--
-- Sez's rule is mark, never delete, so a superseded tie is flagged and kept.

alter table public.parcel_mailchimp_members
  add column if not exists match_source  text,
  add column if not exists evidence_on   date,
  add column if not exists sold_on       date,
  add column if not exists past_owner    boolean not null default false,
  add column if not exists member_email  text;

create index if not exists pmm_past_owner on public.parcel_mailchimp_members (past_owner) where past_owner;
create index if not exists pmm_member_email on public.parcel_mailchimp_members (lower(member_email));

-- member_email is on EVERY tie, not just email-matched ones. Without it the
-- flag could be read on the home profile and nowhere else: past_owner sits on
-- a Mailchimp member id that exists nowhere else in this database, while the
-- upload pool and the batch builder work in emails and APNs. 631 of the 633
-- flags are address matches, which carried no email at all.

-- The ties as they stood before the rebuild, so the before/after is checkable.
-- 9,206 rows, one export (2026-12-19), 2,699 openers tied to a home.
--   create table public.parcel_mailchimp_members_backup_20261223 as
--     select * from public.parcel_mailchimp_members;

-- ===== how past_owner is decided =====
--
-- Per person-and-home, against the LATEST evidence, not per row. A member can
-- be tied to one home twice -- by the address they typed into Mailchimp in
-- 2019, and by being on the deed in last month's title load -- and "have they
-- gone?" has one answer for the pair. Judging each row on its own date got it
-- wrong 56 times out of 715: it read the 2019 address, saw a sale after it,
-- and called a current owner a past one. The sale was them buying the place.
--
-- Evidence date: for an address tie, Mailchimp's LAST_CHANGED (falling back to
-- DATE_ADDED, OPTIN_TIME, CONFIRM_TIME); for an email tie, when the record
-- carrying that email was loaded. A tie with no date at all is left unflagged
-- -- flagging on a missing date would quietly drop people we simply know less
-- about.
--
-- The sale is the latest close_date in mls_listings where status is sold.
-- Sez's MLS is the authority here, over PropStream and over title.
--
-- Rebuild with:  node tools/match_mailchimp.cjs ~/Downloads/<audience-export-dir>
