-- RealScout home value alerts, stored per contact so they can be acted on later.
--
-- Sez's reason, in his words: "if a lead is not opening emails and they receive
-- monthly reports we will change it to quarterly reports". That decision needs
-- two things side by side -- how often a contact is being sent a home value
-- report, and whether they open anything -- and RealScout's own screen shows
-- only the first. The opens already live in realscout_activity from the
-- existing sync, so this table supplies the missing half.
--
-- Read-only mirror of GET /home-value-alerts. Nothing here writes back to
-- RealScout; changing a schedule stays a thing Sez does himself, in RealScout.

create table if not exists public.realscout_home_value_alerts (
  -- RealScout's own alert id, so a re-sync updates rather than duplicates.
  id                          text primary key,

  -- The contact the alert belongs to. Not a foreign key: the alert list and
  -- the contact list are synced separately and either can run first, so a
  -- constraint here would make the order of two independent jobs matter.
  contact_id                  text,
  contact_url                 text,

  -- The home being valued. This is the address RealScout holds, which is not
  -- always the contact's own address: a seller can watch a home they no
  -- longer live in, and an investor can watch several.
  address                     text,
  city                        text,
  state                       text,
  zipcode                     text,

  -- The same normalized key the MLS and owner data join on, and the parcel it
  -- resolves to. Filled in by the sync where the address can be placed; left
  -- null where it cannot, rather than guessed at.
  address_key                 text,
  resolved_apn                text,

  -- MONTHLY | QUARTERLY | BIANNUALLY | ANNUALLY | MANUAL.
  -- MANUAL is RealScout's word for paused: the alert exists and never sends
  -- on its own. That is why the agent screen counts "Manual Alerts"
  -- separately from "Active Alerts" -- they are one field, not two.
  schedule                    text,
  disabled                    boolean,

  -- What Sez told RealScout the home is worth, where he has said.
  agent_valuation             integer,
  agent_value_low             integer,
  agent_value_high            integer,
  agent_valuation_updated_at  timestamptz,

  last_sent_at                timestamptz,
  next_send_at                timestamptz,

  -- RealScout's own timestamps, kept under rs_ names so they are never
  -- confused with when this row was last read.
  rs_created_at               timestamptz,
  rs_updated_at               timestamptz,

  realscout_url               text,
  synced_at                   timestamptz not null default now()
);

create index if not exists rs_hv_alerts_contact   on public.realscout_home_value_alerts (contact_id);
create index if not exists rs_hv_alerts_apn       on public.realscout_home_value_alerts (resolved_apn);
create index if not exists rs_hv_alerts_schedule  on public.realscout_home_value_alerts (schedule);
create index if not exists rs_hv_alerts_disabled  on public.realscout_home_value_alerts (disabled);
create index if not exists rs_hv_alerts_addr_key  on public.realscout_home_value_alerts (address_key);

-- Where the last run stopped, so a sync picks up rather than starting over.
-- One row, id = 1, exactly like realscout_activity_sync.
create table if not exists public.realscout_hv_alert_sync (
  id            integer primary key default 1,
  cursor        text,
  last_run_at   timestamptz,
  last_full_at  timestamptz,
  seen          integer,
  constraint realscout_hv_alert_sync_one_row check (id = 1)
);
insert into public.realscout_hv_alert_sync (id) values (1) on conflict (id) do nothing;

-- "Automatically expose new tables" is off on this project, so a new table
-- arrives with no select grant and the API answers 42501 -- which reads on
-- screen as "no data" rather than as an error. Granted explicitly.
grant select, insert, update, delete on public.realscout_home_value_alerts to service_role;
grant select, insert, update, delete on public.realscout_hv_alert_sync to service_role;
