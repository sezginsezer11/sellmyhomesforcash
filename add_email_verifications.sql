-- Email verification, from NeverBounce.
--
-- Run this in the Supabase SQL editor, then node tools/verify_emails.cjs.
--
-- TWO RULES FROM SEZ, built into the shape of this:
--   1. Mark each email with exactly what NeverBounce says. Never delete or
--      change an email. Nothing here writes to farm.owner_contacts at all --
--      the verdict lives beside the address, not on it.
--   2. Keep our own permanent copy. NeverBounce deletes job results after
--      45-90 days, so every field it returns is kept in the history table and
--      never updated, whatever happens to the job at their end.
--
-- Keyed on the ADDRESS, not on the contact row: the same address sits on
-- several homes (a couple who own two parcels), and NeverBounce answers about
-- the address, not about the home. Verifying it once is also one credit
-- instead of several.

create table if not exists public.email_verifications (
  email                text primary key,       -- lower-cased and trimmed
  result               text not null,          -- valid|invalid|catchall|unknown|disposable
  result_code          smallint,               -- NeverBounce's own numeric code
  flags                text[],                 -- e.g. free_email_host, role_account
  suggested_correction text,                   -- their guess at a typo, if any
  job_id               text,
  checked_at           timestamptz not null default now(),
  constraint email_verifications_result_check check (
    result in ('valid','invalid','catchall','unknown','disposable'))
);

comment on table public.email_verifications is
  'The current NeverBounce verdict per email address. One row per address. '
  'Nothing here changes an email: farm.owner_contacts is never written to.';

-- Append-only. One row per check, never updated, because this is the copy that
-- outlives NeverBounce''s own retention.
create table if not exists public.email_verification_history (
  id         bigserial primary key,
  email      text not null,
  job_id     text,
  result     text,
  raw        jsonb not null,                   -- every field they returned
  checked_at timestamptz not null default now()
);

create index if not exists email_verification_history_email_idx
  on public.email_verification_history (email, checked_at desc);
create index if not exists email_verifications_result_idx
  on public.email_verifications (result);

alter table public.email_verifications        enable row level security;
alter table public.email_verification_history enable row level security;

-- Read for the admin pages (which already sit behind their own check), write
-- for the importer only.
grant select on public.email_verifications, public.email_verification_history to authenticated;
grant select, insert, update on public.email_verifications to service_role;
grant select, insert on public.email_verification_history to service_role;
grant usage, select on sequence public.email_verification_history_id_seq to service_role;

notify pgrst, 'reload schema';
