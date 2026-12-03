-- Run this in Supabase > SQL Editor for the sellmyhomesforcash project.
-- Safe to re-run: every statement is if-not-exists.
-- ===== Which lead is which parcel =====
--
-- RealScout contacts and Real Geeks leads are people. mls_parcels and
-- farm.properties are homes. This table is the join between them, and it is a
-- table rather than a view for two reasons:
--
--   * The match is a judgement, not a fact. It is made by a rule that can be
--     improved, and keeping the answer means a change to the rule can be seen
--     rather than silently rewriting history.
--   * The parcel search filters on it ("parcels where I already know the
--     owner"). Recomputing the match for 15,000 parcels on every search would
--     make the first page slow for the sake of a column.
--
-- Two ways to match, and they are kept apart rather than merged into one
-- answer, because they mean different things:
--
--   address  the lead's own street address IS this home. Normalised by the
--            same lib/mls.js normalizeAddressKey() that keys mls_listings and
--            the county's address points, so "10424 Abalone Landing Ter" and
--            "...Terrace" are the same address. Exact only: street + ZIP. A
--            lead with no ZIP does not match, because one street name can
--            exist in two cities and a wrong pairing is worse than none.
--   email    the lead's email address belongs to an owner of this home, via
--            farm.owner_contacts. This finds the owner who gave a different
--            mailing address from the home itself, which the address rule
--            cannot.
--
-- One lead can hold several rows: matched by address to the home they live in
-- and by email to two others they own. That is a true answer, not a conflict.

create table if not exists public.lead_parcel_matches (
  source      text not null check (source in ('realscout', 'realgeeks')),
  lead_id     text not null,
  apn         text not null check (apn ~ '^[0-9]+$'),
  method      text not null check (method in ('address', 'email')),

  -- What the match was made on, kept so a surprising pairing can be explained
  -- without re-deriving it: the address key, or the email address.
  matched_on  text,
  matched_at  timestamptz not null default now(),

  primary key (source, lead_id, method, apn)
);

create index if not exists lead_match_apn_idx    on public.lead_parcel_matches (apn);
create index if not exists lead_match_lead_idx   on public.lead_parcel_matches (source, lead_id);
create index if not exists lead_match_method_idx on public.lead_parcel_matches (method);

-- Same posture as every other table holding other people's details: RLS on
-- with no policies, nothing granted to the keys that reach a browser, and the
-- server reads it with the service role after checking the caller is an admin.
alter table public.lead_parcel_matches enable row level security;
revoke all on public.lead_parcel_matches from public, anon, authenticated;
grant select, insert, update, delete on public.lead_parcel_matches to service_role;

-- Check
select
  source,
  method,
  count(*)                 as matches,
  count(distinct lead_id)  as leads,
  count(distinct apn)      as parcels
from public.lead_parcel_matches
group by source, method
order by source, method;
