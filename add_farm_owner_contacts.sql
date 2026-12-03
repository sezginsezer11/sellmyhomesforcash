-- Run this in Supabase > SQL Editor for the sellmyhomesforcash project.
-- ===== Owner phone numbers and emails from skip-trace exports =====
--
-- Why this is needed: farm.contacts holds ONE phone and ONE email per person,
-- and it is keyed by (source, source_id) for CRM-style records. A skip-trace
-- export carries up to five phones — each with its own type and DNC flag — and
-- four emails for a single owner. Pushing that into farm.contacts would either
-- throw four phone numbers away or invent nine fake contact records per owner.
-- This table holds them as what they are: several ways to reach one owner.
--
-- The DNC flag is the reason this is a column and not a note. A number marked
-- DNC must never end up on a call list, so it travels with the number itself.

create table if not exists farm.owner_contacts (
  id          bigint generated always as identity primary key,
  owner_id    uuid references farm.owners(id) on delete cascade,
  apn         text references farm.properties(apn) on delete cascade,

  kind        text not null check (kind in ('phone', 'email')),
  value       text not null,            -- the number or address, as exported
  label       text,                     -- "Mobile", "Landline", "VOIP" …
  dnc         boolean not null default false,
  rank        integer,                  -- 1 = "Phone 1" / "Email 1" in the file

  source      text,
  batch_id    uuid references farm.import_batches(id) on delete set null,
  created_at  timestamptz not null default now(),

  -- The same number imported twice for the same owner is the same number.
  unique (owner_id, kind, value)
);

create index if not exists owner_contacts_apn_idx   on farm.owner_contacts (apn);
create index if not exists owner_contacts_value_idx on farm.owner_contacts (kind, value);
create index if not exists owner_contacts_dnc_idx   on farm.owner_contacts (dnc) where dnc;

-- Litigator: someone who has sued over unsolicited contact. Kept on the owner
-- rather than on one phone number, because it applies to the person.
alter table farm.owners add column if not exists litigator    boolean not null default false;
alter table farm.owners add column if not exists company_name text;

-- "Automatically expose new tables" is off in the Data API settings, so a new
-- table arrives with no grants and the API answers 42501. Same rule as the rest
-- of the farm schema: the server only, never anon or authenticated.
alter table farm.owner_contacts enable row level security;
grant select, insert, update, delete on farm.owner_contacts to service_role;
grant usage, select on all sequences in schema farm to service_role;

-- Every way to reach the current owners of a home, with the do-not-call numbers
-- already separated out so a call list can't pick one up by accident.
create or replace view farm.v_owner_contacts with (security_invoker = true) as
select
  p.apn,
  p.address_line,
  p.zip,
  o.id            as owner_id,
  o.owner_name,
  o.litigator,
  c.kind,
  c.value,
  c.label,
  c.dnc,
  c.rank
from farm.properties p
join farm.property_owners po on po.apn = p.apn and po.is_current
join farm.owners o           on o.id = po.owner_id
join farm.owner_contacts c   on c.owner_id = o.id
order by p.apn, o.owner_name, c.kind, c.rank;

grant select on farm.v_owner_contacts to service_role;

-- Check
select
  (select count(*) from farm.owner_contacts)                         as contact_rows,
  (select count(*) from farm.owner_contacts where kind = 'phone')    as phones,
  (select count(*) from farm.owner_contacts where kind = 'email')    as emails,
  (select count(*) from farm.owner_contacts where dnc)               as dnc_numbers,
  (select count(*) from farm.owners where litigator)                 as litigators;
