-- Run this in Supabase > SQL Editor for the sellmyhomesforcash project.
-- Needs add_parcel_mailchimp.sql to have been run first. Safe to re-run.
--
-- ===== who has opened a Mailchimp email at least once =====
--
-- "Opened at least once" is a segment in Mailchimp, and Mailchimp is the only
-- place that knows it: the audience export carries MEMBER_RATING but no open
-- history, and nothing in this database records a campaign open. So the
-- segment is exported as a list of addresses and loaded by
-- tools/match_mailchimp_openers.cjs.
--
-- This table holds the LEIDs of the members who opened, and the date of the
-- segment export they came from. Nothing else: no email addresses, no names,
-- no open counts, no campaign history. Parcels are reached by joining
-- public.parcel_mailchimp_members, which is the same mapping the "In
-- Mailchimp" filter uses -- so an opener is always a subset of a member, and
-- the 6,416 rows that matched on a member's ADDRESS rather than their email
-- carry their parcels across too. Matching the segment straight to
-- farm.owner_contacts instead would have dropped 4,777 parcels.
--
-- segment_on is part of the key so a later export can be loaded beside an
-- earlier one and the view can read whichever is current; the loader replaces
-- a date rather than appending to it, so re-running one export corrects it.
--
--   node tools/match_mailchimp_openers.cjs \
--     ~/Downloads/mailchimp-openers-segment-<date>.txt \
--     ~/Downloads/audience_export_<id>
--
-- The export directory is needed as well as the segment file, and that is a
-- direct cost of not storing anyone's email address here: the LEIDs in
-- parcel_mailchimp_members cannot be matched to an email-keyed list without
-- the export that produced them. Worth paying -- the audience stays in
-- Mailchimp -- but it means a segment file alone is not enough.

create table if not exists public.mailchimp_opener_members (
  member_leid text not null,
  segment_on  date not null,
  matched_at  timestamptz not null default now(),
  primary key (member_leid, segment_on)
);

-- The join key the parcel list reads it by.
create index if not exists mailchimp_opener_members_leid
  on public.mailchimp_opener_members (member_leid);

-- Server only, like everything else here.
alter table public.mailchimp_opener_members enable row level security;
grant select, insert, update, delete on public.mailchimp_opener_members to service_role;

comment on table public.mailchimp_opener_members is
  'Mailchimp members who have opened at least one email, as of a segment export. Holds the member LEID only — no email addresses, names or campaign history; join to public.parcel_mailchimp_members to reach parcels. Loaded by tools/match_mailchimp_openers.cjs.';

-- Check: how many members, and how many parcels they reach. An opener must
-- always be a member, so openers_outside_mailchimp has to be 0.
select
  (select count(*) from public.mailchimp_opener_members) as opener_members,
  (select count(distinct m.apn)
     from public.parcel_mailchimp_members m
     join public.mailchimp_opener_members o on o.member_leid = m.member_leid) as parcels_with_opener,
  (select count(*) from (
     select distinct m.apn from public.parcel_mailchimp_members m
     join public.mailchimp_opener_members o on o.member_leid = m.member_leid
     except
     select distinct apn from public.parcel_mailchimp_members
   ) q) as openers_outside_mailchimp;
