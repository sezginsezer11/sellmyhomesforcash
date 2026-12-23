-- ===== what we have already sent, and who we decided to stop sending to =====
--
-- Two gaps the first batch found on the day it went out, 22 December 2026.
--
-- 1. farm.suppressions existed and was empty, and nothing read it. RealScout
--    refused Jay Sorensen as an "Existing deleted client" and he was recorded
--    there by hand. Unless email_suppressions reads that table, the next
--    build offers him again.
--
-- 2. Nothing recorded what had been uploaded. A contact only starts
--    excluding itself once a RealScout contact sync has run and it appears in
--    realscout_contacts -- and no sync had run. The builder would have
--    offered all 24 again the next day.
--
-- These are two different facts and they are kept apart. A suppression says
-- "never write to this person". An upload says "this person is already on
-- RealScout" -- they are not refusing anything, they are about to start
-- getting the drip. Folding uploads into the one list of refusals would make
-- that list wrong the moment anything else asked it a question.

create table if not exists public.realscout_uploaded (
  email       text primary key,
  apn         text,
  batch       text not null,
  uploaded_on date not null default current_date,
  note        text,
  created_at  timestamptz not null default now()
);

comment on table public.realscout_uploaded is
  'One row per address handed to RealScout, so a later batch cannot offer it again before the contact sync catches up.';

create index if not exists realscout_uploaded_batch on public.realscout_uploaded (batch);
grant select on public.realscout_uploaded to service_role;

-- Batch 1, sent 22 December 2026: 24 Pacific Highlands Ranch contacts.
-- Jay Sorensen is NOT here -- RealScout refused him, so he was never
-- uploaded. He is in farm.suppressions instead, which is the right place:
-- the refusal is a standing instruction, not a delivery.
-- (The 24 rows are in the migration of the same name; they are a record of
-- one day's send, not schema, so they are not repeated here.)

-- ===== the do-not-upload list now reads our own decisions too =====
--
-- public.email_suppressions gains a branch over farm.suppressions: the list
-- Sez and this app write to directly. channel 'all' or 'email' counts; a row
-- recording a postal-only refusal does not stop an email.
--
--   UNION ALL
--    SELECT email_key(s.email), lower(btrim(s.email)),
--           'our own list', coalesce(nullif(btrim(s.reason), ''), 'suppressed by hand')
--      FROM farm.suppressions s
--     WHERE s.email like '%@%'
--       AND coalesce(s.channel, 'all') in ('all', 'email');
--
-- The full view body is in the migration add_realscout_uploaded_and_farm_suppressions.
