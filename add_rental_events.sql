-- A place for rental facts, which the MLS data here has none of.
--
-- Sez asked on 2026-12-23 to "prepare a place for listed for rent, rent date
-- price etc, rented so i can use that later when we have the data", and then,
-- asked whether to keep an empty spot on the page or hide it, said "Hide it
-- until then". So this is the store; nothing shows on a home until that home
-- has a row here.
--
-- Why a table rather than a column on mls_listings: that table is sale-only
-- and cannot carry a lease. Its property_sub_type holds exactly four values
-- (Single Family Residence 25,300, Condominium 4,457, Townhouse 2,737, Own
-- Your Own 1) and its status_normalized six (sold, expired, canceled, active,
-- withdrawn, pending) -- no lease sub-type, no leased or rented status, and no
-- rent column anywhere in it. There is nowhere in the existing data for a rent
-- to go.
--
-- NO FOREIGN KEY on apn, deliberately. farm.mail_sends points at
-- farm.properties(apn), which holds 17,935 of the map's 29,902 homes, so a
-- row for any of the other 12,398 is refused outright. A home can be let
-- whether or not it is in that table, and a rental that cannot be recorded is
-- worse than one recorded against an APN nothing else knows yet.

create table if not exists farm.rental_events (
  id          bigserial primary key,
  apn         text not null,
  event       text not null check (event in ('listed_for_rent', 'rented', 'off_rental_market')),
  event_date  date not null,
  price       numeric,              -- the rent, per month, as asked or agreed
  source      text,                 -- where it came from: an MLS feed, a manager, Sez
  notes       text,
  created_at  timestamptz not null default now(),
  unique (apn, event, event_date)
);

create index if not exists rental_events_apn_idx on farm.rental_events (apn);

grant select on farm.rental_events to service_role;
