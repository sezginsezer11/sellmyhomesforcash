-- =====================================================================
-- FARM DATABASE  ·  sellmyhomesforcash Supabase project
-- Homeowner database for Carmel Valley, Del Mar and Rancho Santa Fe
-- Everything lives in its own "farm" schema so it can be moved later
-- with:  pg_dump --schema=farm
-- Paste this whole file into Supabase > SQL Editor > New query > Run
--
-- ALREADY APPLIED to the sellmyhomesforcash project on 2026-12-03. This file is
-- the record of what is live; re-running it fails on the first create table
-- (no `if not exists`) and rolls back. Verified after the run: all 12 tables and
-- 6 views present; the anon key gets 42501 "permission denied for schema farm"
-- on every one, read and write; the service role can insert, update (updated_at
-- trigger fires) and delete. No explicit `grant execute` is needed -- Postgres
-- checks EXECUTE at create trigger time, not when the trigger fires.
-- =====================================================================

begin;

create schema if not exists farm;

-- ---------------------------------------------------------------------
-- Helper: keeps updated_at current on every edit
-- ---------------------------------------------------------------------
create or replace function farm.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- ---------------------------------------------------------------------
-- 1. IMPORTS — every CSV you load is kept in its original form
-- ---------------------------------------------------------------------
create table farm.import_batches (
  id           uuid primary key default gen_random_uuid(),
  source       text not null check (source in
                 ('title','county','mls','realgeeks','homesez','mojo','email','manual','other')),
  file_name    text,
  row_count    integer,
  notes        text,
  imported_at  timestamptz not null default now()
);

create table farm.import_rows (
  id          bigint generated always as identity primary key,
  batch_id    uuid not null references farm.import_batches(id) on delete cascade,
  row_number  integer,
  data        jsonb not null
);
create index import_rows_batch_idx on farm.import_rows (batch_id);

-- ---------------------------------------------------------------------
-- 2. PROPERTIES — one row per home, keyed by APN (digits only)
-- ---------------------------------------------------------------------
create table farm.properties (
  apn              text primary key check (apn ~ '^[0-9]+$'),
  address_line     text not null,              -- e.g. 5815 GABLEWOOD WAY
  unit             text,
  city             text,
  state            text not null default 'CA',
  zip              text,
  address_key      text generated always as
                     (regexp_replace(upper(address_line || coalesce(' ' || unit, '')), '[^A-Z0-9]', '', 'g')) stored,
  area             text check (area in ('carmel_valley','del_mar','rancho_santa_fe','other')),
  community        text,                       -- e.g. Pacific Highlands Ranch, Torrey Hills
  property_type    text check (property_type in ('single_family','attached','land','other')),
                                               -- attached = condos + townhomes together
  beds             numeric(4,1),
  baths            numeric(4,1),
  living_sqft      integer,
  lot_sqft         integer,
  year_built       integer,
  last_sale_date   date,
  last_sale_price  numeric(14,2),
  latitude         double precision,
  longitude        double precision,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create index properties_address_key_idx on farm.properties (address_key);
create index properties_area_idx        on farm.properties (area, community);
create index properties_sale_date_idx   on farm.properties (last_sale_date);
create trigger properties_updated_at before update on farm.properties
  for each row execute function farm.set_updated_at();

-- ---------------------------------------------------------------------
-- 3. OWNERS — as recorded (individuals, trusts, LLCs) + mailing address
-- ---------------------------------------------------------------------
create table farm.owners (
  id                    uuid primary key default gen_random_uuid(),
  owner_name            text not null,          -- e.g. SMITH JOHN & JANE TR
  first_name            text,
  last_name             text,
  is_trust              boolean not null default false,
  is_entity             boolean not null default false,   -- LLC / corporation
  mailing_address_line  text,
  mailing_city          text,
  mailing_state         text,
  mailing_zip           text,
  source                text,
  batch_id              uuid references farm.import_batches(id) on delete set null,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now()
);
create index owners_name_idx on farm.owners (upper(owner_name));
create trigger owners_updated_at before update on farm.owners
  for each row execute function farm.set_updated_at();

create table farm.property_owners (
  apn              text not null references farm.properties(apn) on delete cascade,
  owner_id         uuid not null references farm.owners(id) on delete cascade,
  is_current       boolean not null default true,
  ownership_start  date,
  primary key (apn, owner_id)
);
create index property_owners_owner_idx on farm.property_owners (owner_id);

-- ---------------------------------------------------------------------
-- 4. MLS HISTORY — from your Paragon / CRMLS exports
-- ---------------------------------------------------------------------
create table farm.mls_events (
  id                   uuid primary key default gen_random_uuid(),
  mls_number           text not null unique,
  apn                  text references farm.properties(apn) on delete set null,
  status               text not null check (status in
                         ('active','pending','sold','expired','canceled','withdrawn')),
  address_line         text,
  property_type        text,
  list_date            date,
  off_market_date      date,
  close_date           date,
  original_list_price  numeric(14,2),
  list_price           numeric(14,2),
  close_price          numeric(14,2),
  days_on_market       integer,
  subdivision          text,
  batch_id             uuid references farm.import_batches(id) on delete set null,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);
create index mls_events_apn_idx    on farm.mls_events (apn);
create index mls_events_status_idx on farm.mls_events (status);
create trigger mls_events_updated_at before update on farm.mls_events
  for each row execute function farm.set_updated_at();

-- ---------------------------------------------------------------------
-- 5. CONTACTS — people from Real Geeks, homesez, Mojo, past clients
-- ---------------------------------------------------------------------
create table farm.contacts (
  id             uuid primary key default gen_random_uuid(),
  first_name     text,
  last_name      text,
  email          text,
  phone          text,
  source         text not null check (source in
                   ('realgeeks','homesez','mojo','past_client','sphere','manual','other')),
  source_id      text,                     -- the record's ID in that system
  email_opt_in   boolean not null default false,   -- only email contacts marked true
  notes          text,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  unique (source, source_id)
);
create index contacts_email_idx on farm.contacts (lower(email));
create trigger contacts_updated_at before update on farm.contacts
  for each row execute function farm.set_updated_at();

create table farm.contact_properties (
  contact_id    uuid not null references farm.contacts(id) on delete cascade,
  apn           text not null references farm.properties(apn) on delete cascade,
  relationship  text not null default 'owner' check (relationship in
                  ('owner','resident','interested','past_client','other')),
  primary key (contact_id, apn)
);
create index contact_properties_apn_idx on farm.contact_properties (apn);

-- ---------------------------------------------------------------------
-- 6. ACTIVITY — the signals that trigger mail and email
-- ---------------------------------------------------------------------
create table farm.activities (
  id             bigint generated always as identity primary key,
  contact_id     uuid references farm.contacts(id) on delete cascade,
  apn            text references farm.properties(apn) on delete set null,
  source         text not null,
  activity_type  text not null check (activity_type in
                   ('home_value_request','listing_view','saved_search','form_submit',
                    'email_open','email_click','call','mail_response','other')),
  occurred_at    timestamptz not null,
  details        jsonb not null default '{}'::jsonb,
  batch_id       uuid references farm.import_batches(id) on delete set null
);
create index activities_apn_idx     on farm.activities (apn, occurred_at desc);
create index activities_contact_idx on farm.activities (contact_id, occurred_at desc);
create index activities_type_idx    on farm.activities (activity_type, occurred_at desc);

-- ---------------------------------------------------------------------
-- 7. CAMPAIGNS + SENDS — what went to which home, so nothing doubles up
-- ---------------------------------------------------------------------
create table farm.campaigns (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  brand       text not null check (brand in ('kw','smhfc')),   -- never mix the two
  channel     text not null check (channel in ('postcard','letter','email')),
  segment     text,                       -- name of the segment view used
  status      text not null default 'draft' check (status in ('draft','scheduled','sent','canceled')),
  send_date   date,
  vendor      text,
  notes       text,
  created_at  timestamptz not null default now()
);

create table farm.mail_sends (
  id              bigint generated always as identity primary key,
  campaign_id     uuid not null references farm.campaigns(id) on delete cascade,
  apn             text not null references farm.properties(apn) on delete cascade,
  recipient_name  text,
  address_line    text not null,
  city            text,
  state           text,
  zip             text,
  status          text not null default 'queued' check (status in
                    ('queued','sent','delivered','returned','failed')),
  vendor_ref      text,
  sent_at         timestamptz,
  unique (campaign_id, apn)
);
create index mail_sends_apn_idx on farm.mail_sends (apn);

-- ---------------------------------------------------------------------
-- 8. SUPPRESSIONS — do-not-mail / opt-outs, checked before every send
-- ---------------------------------------------------------------------
create table farm.suppressions (
  id          uuid primary key default gen_random_uuid(),
  apn         text references farm.properties(apn) on delete cascade,
  contact_id  uuid references farm.contacts(id) on delete cascade,
  email       text,
  channel     text not null default 'all' check (channel in ('mail','email','all')),
  reason      text,
  created_at  timestamptz not null default now(),
  check (apn is not null or contact_id is not null or email is not null)
);
create index suppressions_apn_idx   on farm.suppressions (apn);
create index suppressions_email_idx on farm.suppressions (lower(email));

-- =====================================================================
-- SEGMENT VIEWS — the targeting rules, stored in the database
-- =====================================================================

-- Latest MLS status per home
create view farm.v_latest_mls with (security_invoker = true) as
select distinct on (e.apn)
  e.apn, e.mls_number, e.status, e.list_price, e.original_list_price, e.close_price,
  coalesce(e.close_date, e.off_market_date, e.list_date) as event_date
from farm.mls_events e
where e.apn is not null
order by e.apn, coalesce(e.close_date, e.off_market_date, e.list_date) desc nulls last, e.updated_at desc;

-- Every mailable home: owner names + where to send (suppressed homes removed)
create view farm.v_mail_recipients with (security_invoker = true) as
select
  p.apn,
  p.address_line  as property_address,
  p.unit          as property_unit,
  p.city          as property_city,
  p.zip           as property_zip,
  p.area,
  p.community,
  p.property_type,
  n.owner_names,
  coalesce(m.mailing_address_line, p.address_line || coalesce(' ' || p.unit, '')) as mail_address_line,
  coalesce(m.mailing_city,  p.city)  as mail_city,
  coalesce(m.mailing_state, p.state) as mail_state,
  coalesce(m.mailing_zip,   p.zip)   as mail_zip,
  (m.mailing_address_line is not null
   and regexp_replace(upper(m.mailing_address_line), '[^A-Z0-9]', '', 'g') <> p.address_key) as owner_lives_elsewhere
from farm.properties p
left join lateral (
  select string_agg(o.owner_name, ' & ' order by o.owner_name) as owner_names
  from farm.property_owners po
  join farm.owners o on o.id = po.owner_id
  where po.apn = p.apn and po.is_current
) n on true
left join lateral (
  select o.mailing_address_line, o.mailing_city, o.mailing_state, o.mailing_zip
  from farm.property_owners po
  join farm.owners o on o.id = po.owner_id
  where po.apn = p.apn and po.is_current and o.mailing_address_line is not null
  order by o.created_at
  limit 1
) m on true
where not exists (
  select 1 from farm.suppressions s
  where s.apn = p.apn and s.channel in ('mail','all')
);

-- Segment: owned 7+ years, not currently listed
create view farm.v_seg_long_term_owners with (security_invoker = true) as
select r.*, p.last_sale_date, p.last_sale_price,
       extract(year from age(current_date, p.last_sale_date))::int as years_owned
from farm.v_mail_recipients r
join farm.properties p on p.apn = r.apn
left join farm.v_latest_mls l on l.apn = r.apn
where p.last_sale_date <= current_date - interval '7 years'
  and coalesce(l.status, '') not in ('active','pending');

-- Segment: owner's mailing address is somewhere else
create view farm.v_seg_owner_lives_elsewhere with (security_invoker = true) as
select r.*
from farm.v_mail_recipients r
left join farm.v_latest_mls l on l.apn = r.apn
where r.owner_lives_elsewhere
  and coalesce(l.status, '') not in ('active','pending');

-- Segment: expired / canceled / withdrawn in the last 12 months, not relisted or sold since
create view farm.v_seg_expired_not_relisted with (security_invoker = true) as
select r.*, l.status as last_mls_status, l.event_date as off_market_date,
       l.list_price as last_list_price, l.mls_number
from farm.v_latest_mls l
join farm.v_mail_recipients r on r.apn = l.apn
where l.status in ('expired','canceled','withdrawn')
  and l.event_date >= current_date - interval '12 months';

-- Segment: looked up their own home's value in the last 90 days
create view farm.v_seg_home_value_requests with (security_invoker = true) as
select r.*, a.occurred_at as requested_at, a.source as request_source
from (
  select distinct on (apn) apn, occurred_at, source
  from farm.activities
  where activity_type = 'home_value_request'
    and apn is not null
    and occurred_at >= now() - interval '90 days'
  order by apn, occurred_at desc
) a
join farm.v_mail_recipients r on r.apn = a.apn
left join farm.v_latest_mls l on l.apn = r.apn
where coalesce(l.status, '') not in ('active','pending');

-- =====================================================================
-- SECURITY — no public access at all; only your server (service role)
-- =====================================================================
alter table farm.import_batches     enable row level security;
alter table farm.import_rows        enable row level security;
alter table farm.properties         enable row level security;
alter table farm.owners             enable row level security;
alter table farm.property_owners    enable row level security;
alter table farm.mls_events         enable row level security;
alter table farm.contacts           enable row level security;
alter table farm.contact_properties enable row level security;
alter table farm.activities         enable row level security;
alter table farm.campaigns          enable row level security;
alter table farm.mail_sends         enable row level security;
alter table farm.suppressions       enable row level security;

revoke all on schema farm from public, anon, authenticated;
revoke all on all tables in schema farm from public, anon, authenticated;
revoke all on all sequences in schema farm from public, anon, authenticated;
revoke execute on all functions in schema farm from public, anon, authenticated;

grant usage on schema farm to service_role;
grant select, insert, update, delete on all tables in schema farm to service_role;
grant usage, select on all sequences in schema farm to service_role;

alter default privileges in schema farm grant select, insert, update, delete on tables to service_role;
alter default privileges in schema farm grant usage, select on sequences to service_role;
alter default privileges in schema farm revoke all on tables from anon, authenticated;
alter default privileges in schema farm revoke execute on functions from public;

commit;

-- Check: should list 12 tables and 6 views
select table_type, table_name
from information_schema.tables
where table_schema = 'farm'
order by table_type, table_name;
