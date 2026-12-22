-- Run this in Supabase > SQL Editor for the sellmyhomesforcash project.
-- Then re-run add_mls_parcels_mapped_view.sql, which is where the
-- has_mailchimp column on the parcel list comes from. Safe to re-run.
--
-- ===== who is already in the Mailchimp audience =====
--
-- RealScout and Real Geeks are synced into Supabase and matched from there
-- (lib/leadmatch.js, public.lead_parcel_matches). Mailchimp is not synced, so
-- this holds the answer rather than the audience: which parcel, which member,
-- how it matched, and what their status was in that export.
--
-- Deliberately NOT part of lead_parcel_matches, for two reasons. That table's
-- source column is constrained to the two CRMs, and more to the point its
-- contract is "every row for a source can be rebuilt from a Supabase table" --
-- matchSource() clears a source and recomputes it. Nothing here can be
-- rebuilt from inside the database: it comes off a CSV on someone's Mac.
-- Putting it in that table would quietly break that promise.
--
-- What this does NOT hold, on purpose: names, phone numbers, birthdays,
-- marketing permissions, opt-in IPs, or any of the other twenty-odd columns a
-- Mailchimp export ships. The audience stays in Mailchimp. matched_on is
-- either the owner email already on file in farm.owner_contacts or the
-- normalized address key, so nothing new about a person is stored here.
--
-- status is kept because it has to be: a member who unsubscribed is in the
-- audience and must not be emailed, and a cleaned address is one that bounced.
-- The filter on screen treats all three as "in Mailchimp" -- that is what
-- membership means -- but the distinction is here for anything that needs it.
--
-- Loaded by tools/match_mailchimp.cjs:
--   node tools/match_mailchimp.cjs ~/Downloads/audience_export_<id>
-- exported_on names the export, and re-running replaces that export's rows,
-- so a fresh export corrects the last one rather than piling up beside it.

create table if not exists public.parcel_mailchimp_members (
  apn          text not null check (apn ~ '^[0-9]+$'),
  member_leid  text not null,
  method       text not null check (method in ('address','email')),
  status       text not null check (status in ('subscribed','unsubscribed','cleaned')),
  matched_on   text,
  exported_on  date not null,
  matched_at   timestamptz not null default now(),
  primary key (apn, member_leid, method)
);

-- The join key the parcel list reads it by.
create index if not exists parcel_mailchimp_members_apn
  on public.parcel_mailchimp_members (apn);

-- Server only, like everything else here. RLS on with no policies: nothing
-- but the service role should ever read it, and the service role is not
-- subject to RLS.
alter table public.parcel_mailchimp_members enable row level security;
grant select, insert, update, delete on public.parcel_mailchimp_members to service_role;

comment on table public.parcel_mailchimp_members is
  'Which parcels have an owner or resident in the Mailchimp audience. One row per (parcel, member, how it matched). Loaded by tools/match_mailchimp.cjs from a Mailchimp audience export; exported_on says which export. Holds no member names, phones or marketing fields.';

-- Check
select exported_on, status, count(*) as rows, count(distinct apn) as parcels
from public.parcel_mailchimp_members
group by 1, 2
order by 1 desc, 2;
