-- Run this in Supabase > SQL Editor for the sellmyhomesforcash project.
-- Safe to re-run: every statement is if-not-exists.
-- ===== Real Geeks leads: the CRM export, kept here =====
--
-- Real Geeks has no API we can pull from, so this arrives as a file: the lead
-- export from leads.realgeeks.com, dropped into /admin/realgeeks. That is the
-- difference from realscout_contacts, which is synced over RealScout's API.
-- Everything else follows the same idea -- one row per lead, keyed on the
-- vendor's own id so a re-upload updates in place instead of duplicating.
--
-- NO APN. A lead's street address is where they live (or where they asked
-- about), and it is stored as plain text and nothing more: these rows are
-- deliberately not joined to parcels, farm.properties or the map. When that
-- link is wanted it gets its own column and its own decision, not a quiet
-- guess made at import time.
--
-- The export carries 54 columns. All of them are kept: the ones below as
-- columns, and the whole row verbatim in raw, so a field left out today can be
-- filed into a column later without asking for the file again.

create table if not exists public.realgeeks_leads (
  -- Real Geeks' "Unique Identifier". A row that arrives without one gets a
  -- deterministic id derived from its name, email and phone, so re-uploading
  -- the same file still updates rather than duplicates.
  id                      text primary key,
  id_synthetic            boolean not null default false,

  -- who they are
  first_name              text,
  last_name               text,
  email                   text,
  phone                   text,
  alternate_phone         text,
  office_phone            text,
  fax                     text,

  -- their address, as typed into Real Geeks. Not validated, not geocoded and
  -- not matched to a parcel.
  street                  text,
  city                    text,
  state                   text,
  zip                     text,

  -- how Real Geeks files them
  lead_type               text,          -- "Buyer and seller", "Buyer", "Seller" ...
  source                  text,          -- "Real Geeks Import", "Organic" ...
  source_details          text,
  status                  text,          -- "Blank" is one of their real values, not an empty cell
  timeframe               text,
  urgency                 text,          -- Hot / Warm / Cold
  area                    text,
  assigned_agent          text,
  assigned_lender         text,

  -- what they said they want
  home_type               text,
  min_beds                numeric,
  min_baths               numeric,
  min_price               numeric,
  max_price               numeric,
  square_footage          numeric,
  average_property_price  numeric,
  number_of_searches      integer,

  -- notes, kept as typed. Agents write to each other in these.
  important_notes         text,
  misc_notes              text,

  -- a second person on the same lead: spouse, partner, co-buyer
  second_name             text,
  second_email            text,
  second_phone            text,
  second_cell_phone       text,
  second_office_phone     text,
  second_fax              text,
  second_street           text,
  second_city             text,
  second_state            text,
  second_zip              text,

  -- flags. Null means the column was blank, which is not the same as FALSE:
  -- "we were never told" and "we were told no" read differently when the
  -- question is whether it is legal to call someone.
  wrong_number            boolean,
  bad_email               boolean,
  opted_out_email         boolean,
  opted_in_lender_tcpa    boolean,

  -- the export's timestamps, which arrive as "2017-11-02 11:02:53 -1000"
  start_date              timestamptz,
  last_active_at          timestamptz,
  last_communication_at   timestamptz,
  last_favorited_at       timestamptz,
  last_shared_property_at timestamptz,
  last_valuation_at       timestamptz,

  property_valuation_address text,
  lead_manager_url        text,

  -- Comma-separated in the file ("notvisited, only sez, pardee homes"), split
  -- into an array here so the filter can offer real tags with counts rather
  -- than asking for a substring. jsonb to match realscout_contacts.tags.
  tags                    jsonb not null default '[]'::jsonb,

  -- The row exactly as the file had it, header text and all.
  raw                     jsonb,

  -- first_imported_at is never overwritten, so "when did this lead first
  -- appear" survives every later upload.
  first_imported_at       timestamptz not null default now(),
  imported_at             timestamptz not null default now(),
  batch_id                uuid
);

create index if not exists realgeeks_leads_zip_idx       on public.realgeeks_leads (zip);
create index if not exists realgeeks_leads_city_idx      on public.realgeeks_leads (city);
create index if not exists realgeeks_leads_status_idx    on public.realgeeks_leads (status);
create index if not exists realgeeks_leads_urgency_idx   on public.realgeeks_leads (urgency);
create index if not exists realgeeks_leads_agent_idx     on public.realgeeks_leads (assigned_agent);
create index if not exists realgeeks_leads_active_idx    on public.realgeeks_leads (last_active_at desc);
create index if not exists realgeeks_leads_email_idx     on public.realgeeks_leads (lower(email));
create index if not exists realgeeks_leads_tags_idx      on public.realgeeks_leads using gin (tags);

-- ===== one row per uploaded file =====
-- What was uploaded, when, and what it did -- the same "Past uploads" table
-- the Main Database and Off Market uploads show.

create table if not exists public.realgeeks_imports (
  id            uuid primary key default gen_random_uuid(),
  file_name     text,
  label         text,          -- what Sez called this upload
  row_count     integer not null default 0,
  summary       jsonb,
  imported_at   timestamptz not null default now()
);

create index if not exists realgeeks_imports_when_idx on public.realgeeks_imports (imported_at desc);

-- Lead names, phone numbers and notes are personal data belonging to third
-- parties. RLS on with no policies plus grants to service_role only means the
-- anon and authenticated keys -- the ones that reach a browser -- can read
-- nothing at all. Every read goes through /api/realgeeks, which checks the
-- caller is an admin first.
alter table public.realgeeks_leads   enable row level security;
alter table public.realgeeks_imports enable row level security;

revoke all on public.realgeeks_leads   from public, anon, authenticated;
revoke all on public.realgeeks_imports from public, anon, authenticated;

grant select, insert, update, delete on public.realgeeks_leads   to service_role;
grant select, insert, update, delete on public.realgeeks_imports to service_role;

-- Check
select
  (select count(*) from public.realgeeks_leads)   as leads,
  (select count(*) from public.realgeeks_imports) as uploads;
